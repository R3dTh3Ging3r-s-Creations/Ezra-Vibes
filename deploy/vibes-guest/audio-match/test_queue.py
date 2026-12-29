import json
from pathlib import Path
import sqlite3
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).parent/'queue'))
import worker
import fingerprinter
import genres


class QueueTest(unittest.TestCase):
    def setUp(self):
        self.db=sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.row_factory=sqlite3.Row
        self.db.executescript((Path(__file__).parent/'queue'/'schema.sql').read_text())
        self.db.execute("""INSERT INTO jobs(hash,path,media_id,title,state,seconds,fingerprint)
          VALUES (?,'some/file','track','Life','queued',220,'abc')""",('d'*64,))
        self.db.commit()

    def job(self):
        return self.db.execute('SELECT * FROM jobs').fetchone()

    def test_lease_recovery_and_old_response(self):
        job=worker.claim(self.db,5)
        self.assertIsNone(worker.claim(self.db,100))
        again=worker.claim(self.db,190)
        worker.finish(self.db,job,195,hits=[])
        self.assertEqual(self.job()['state'],'running')
        worker.finish(self.db,again,200,hits=[])
        self.assertEqual(self.job()['reason'],'no_match')

    def test_pause_and_rate_limit(self):
        job=worker.claim(self.db,1)
        worker.finish(self.db,job,2,failure=worker.Backoff('rate_limit',60))
        self.assertIsNone(worker.claim(self.db,61))
        job=worker.claim(self.db,500)
        worker.finish(self.db,job,510,failure=worker.Backoff('credentials',0,True))
        self.assertIsNone(worker.claim(self.db,2000))

    def test_provider_response_deduplicated_and_bounded(self):
        raw={'id':'a'*36,'title':'Song','artists':[{'name':'Singer'}],'private':'discard'}
        hits=worker.candidates({'results':[{'score':n,'recordings':[raw]} for n in [.82,.97,2]]})
        self.assertEqual(len(hits),1)
        self.assertEqual(hits[0]['score'],.97)
        self.assertNotIn('private',hits[0])
        for results in ([{'score':.97,'recordings':[raw]}]*13,
                        [{'score':.97,'recordings':[raw]*81}]):
            self.assertTrue(worker.candidates({'results':results})[0]['truncated'])

    def test_reconnect_does_not_exhaust_the_song_retry_budget(self):
        self.db.execute('UPDATE jobs SET attempts=?',(worker.MAX_ATTEMPTS-1,))
        self.db.commit()
        for index in range(3):
            job=worker.claim(self.db,1000+index)
            self.assertIsNotNone(job)
            worker.finish(self.db,job,1000+index,failure=worker.Backoff('credentials',0,True))
            self.assertEqual(self.job()['attempts'],worker.MAX_ATTEMPTS-1)
            self.assertIsNone(worker.claim(self.db,2000))
            with self.db:
                self.db.execute("UPDATE control SET paused=0,reason=NULL")
        job=worker.claim(self.db,1100)
        worker.finish(self.db,job,1101,hits=[])
        self.assertEqual(self.job()['state'],'unmatched')

    def test_outage_then_resume_and_late_throttle_do_not_hide_credentials(self):
        with self.db:
            self.db.execute("""INSERT INTO jobs(hash,path,media_id,title,state,seconds,fingerprint)
              VALUES (?,'second/file','second','Test','queued',90,'abc')""",('e'*64,))
        first,second=worker.claim(self.db,10),worker.claim(self.db,11)
        worker.finish(self.db,first,20,failure=worker.Backoff('credentials',0,True))
        worker.finish(self.db,second,21,failure=worker.Backoff('rate_limit',100))
        paused,reason,until=self.db.execute('SELECT paused,reason,blocked_until FROM control').fetchone()
        self.assertEqual((paused,reason),(1,'credentials'))
        self.assertGreaterEqual(until,121)
        with self.db:
            self.db.execute('UPDATE control SET paused=0,reason=NULL')
        self.assertIsNone(worker.claim(self.db,100))
        recovered=worker.claim(self.db,until+1)
        self.assertIsNotNone(recovered)
        worker.finish(self.db,recovered,until+2,hits=[{'title':'candidate'}])
        self.assertEqual(self.db.execute("select count(*) from jobs where state='review'").fetchone()[0],1)

    def test_retry_after_and_credential_errors(self):
        with patch.object(worker,'HTTPSConnection') as client:
            response=client.return_value.getresponse.return_value
            response.status=503
            response.getheader.return_value='120'
            response.read.return_value=b''
            with self.assertRaises(worker.Backoff) as problem:
                worker.identify({},90,'test')
            self.assertGreaterEqual(problem.exception.delay,120)
            response.status=400
            response.read.return_value=b'{"status":"error","error":{"code":21}}'
            with self.assertRaises(worker.Backoff) as problem:
                worker.identify({},90,'test')
            self.assertTrue(problem.exception.pause)
            self.assertEqual(problem.exception.reason,'credentials')
            client.return_value.close.assert_called()

    def test_invalid_success_does_not_become_a_permanent_no_match(self):
        with patch.object(worker,'HTTPSConnection') as client:
            response=client.return_value.getresponse.return_value
            response.status=200
            response.read.return_value=b'{"status":"ok"}'
            with self.assertRaises(ValueError):
                worker.identify({},90,'test')

    @patch.object(worker.time,'time',return_value=0)
    def test_throttle_dates_and_invalid_headers(self, now):
        with patch.object(worker,'HTTPSConnection') as client:
            response=client.return_value.getresponse.return_value
            for header,wait in [('Thu, 01 Jan 1970 00:02:00 GMT',120),
                                ('2',60),('later',60),('9'*100,60),(None,60)]:
                response.getheader.return_value=header
                self.assertEqual(worker.retry_delay(response,60),wait)
        for t in range(0,3000,500):
            job=worker.claim(self.db,t)
            worker.finish(self.db,job,t,failure=worker.Backoff('rate_limit',60))
            self.assertEqual(self.job()['attempts'],0)
            self.assertIsNone(worker.claim(self.db,t+59))

    def test_persistent_song_errors_are_bounded(self):
        for t in range(0,1000*worker.MAX_ATTEMPTS,1000):
            job=worker.claim(self.db,t)
            worker.finish(self.db,job,t,failure=worker.Backoff('lookup_failed',0))
        self.assertEqual(self.job()['state'],'error')
        self.assertIsNone(worker.claim(self.db,100000))

    def test_reject_unsafe_audio_and_stale_sample(self):
        for path in ('/etc/passwd','../outside','album/../../file'):
            self.assertEqual(fingerprinter.sample(path,'bad')[0],'source_changed')
        with self.db:
            self.db.execute("UPDATE jobs SET state='fingerprint'")
        def changed(*args):
            self.db.execute("UPDATE jobs SET active=0,version=version+1")
            return None,'new',220
        with patch.object(fingerprinter,'sample',changed):
            self.assertTrue(fingerprinter.process(self.db))
        self.assertEqual(self.job()['state'],'fingerprint')

    def test_genre_service_backoff_is_separate_from_audio(self):
        with self.db:
            self.db.execute("UPDATE jobs SET state='automatic',decision=?",(json.dumps({'id':'recording','genres':[]}),))
        with patch.object(genres,'lookup',side_effect=genres.Busy(120)):
            self.assertLess(genres.process(self.db),0)
        self.assertGreaterEqual(self.db.execute('SELECT blocked_until-unixepoch() FROM genre_worker').fetchone()[0],119)
        self.assertEqual(self.db.execute('SELECT blocked_until FROM control').fetchone()[0],0)
        self.assertEqual(self.job()['state'],'automatic')

    def test_musicbrainz_votes_and_concurrent_review(self):
        item={'name':'pop','count':1}
        self.assertEqual(genres.evidence({'genres':[item]}),([],None))
        data={'artist-credit':[{'artist':{'genres':[dict(item,count=4)]}}]}
        self.assertEqual(genres.evidence(data),(['pop'],'performer'))
        self.assertEqual(genres.evidence(dict(data,genres=[item])),(['pop'],'recording'))
        with self.db:
            self.db.execute("UPDATE jobs SET state='automatic',decision=?",(json.dumps({'id':'recording','genres':[]}),))
        def reviewed(*args):
            with self.db:
                self.db.execute("UPDATE jobs SET state='approved',version=version+1")
            return ['pop'],'recording'
        with patch.object(genres,'lookup',reviewed):
            genres.process(self.db)
        self.assertEqual(self.job()['state'],'approved')
        self.assertEqual(json.loads(self.job()['decision'])['genres'],[])
        self.assertFalse(self.db.execute('SELECT * FROM history').fetchall())


if __name__=='__main__':
    unittest.main()
