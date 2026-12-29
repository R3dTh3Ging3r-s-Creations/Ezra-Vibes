import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

import link_user


class LinkingTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.destination = Path(directory.name)/'linked'
        self.response = {'user': {'apikey': 'test_user_only', 'link': {
            'code': 'DEMO-1234', 'expires': '2099-01-01T00:00:00+00:00'}}}

    @patch('builtins.print')
    @patch.object(time, 'sleep')
    @patch.object(link_user, 'api')
    def test_saves_privately_before_waiting_and_can_resume(self, api, sleep, output):
        api.side_effect = [self.response, OSError('offline')]
        with self.assertRaises(OSError):
            link_user.link('test_application',self.destination)
        self.assertEqual(self.destination.stat().st_mode & 0o777, 0o600)
        api.side_effect = [{'key': {'state': 'approved'}}]
        self.assertTrue(link_user.link('test_application',self.destination,check=True))
        self.assertEqual([call.args[0] for call in api.call_args_list],
                         ['request_link','link_status','link_status'])
        self.assertNotIn('test_user_only',str(output.call_args_list))
        self.assertNotIn('test_application',str(output.call_args_list))

    @patch('builtins.print')
    @patch.object(link_user, 'api')
    def test_no_silent_relink_or_overwrite(self, api, output):
        self.destination.touch(mode=0o600)
        self.destination.write_text('prior_test_user')
        api.return_value = {'key': {'state': 'revoked'}}
        self.assertFalse(link_user.link('test_application',self.destination))
        api.assert_called_once_with('link_status','test_application','prior_test_user')
        self.assertEqual(self.destination.read_text(),'prior_test_user')

    @patch.object(link_user, 'api')
    def test_check_never_initiates_link(self, api):
        with self.assertRaises(FileNotFoundError):
            link_user.link('test_application', self.destination, check=True)
        api.assert_not_called()

    @patch.object(link_user, 'api')
    def test_public_directory_refused(self, api):
        os.chmod(self.destination.parent,0o755)
        with self.assertRaises(ValueError):
            link_user.link('test_application',self.destination)
        api.assert_not_called()

    @patch.object(link_user, 'api')
    def test_invalid_or_expired_approval_not_saved(self, api):
        for expires in ['2099-12-31T00:00:00','2000-01-01T00:00:00Z']:
            self.response['user']['link']['expires']=expires
            api.return_value=self.response
            with self.assertRaises(ValueError):
                link_user.link('test_application',self.destination)
            self.assertFalse(self.destination.exists())
