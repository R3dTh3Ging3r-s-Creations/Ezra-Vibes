import {managedAdminMode} from './managed-admin-mode';
import {ManagedAdminAvailability} from './ManagedAdminAvailability';
import {usePlayback} from '../music/PlaybackProvider';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { podcastsEnabled } from '../podcasts/feature';
export function AdminLayout() {
  const {memberAccess}=usePlayback(),managed=managedAdminMode(memberAccess?.session),{pathname}=useLocation();
  return <section className="admin-shell">
    <h1>Admin</h1>
    <p>{managed?'Choose an administration section to see what is available on this server.':'Manage Ezra Audio and member profiles.'}</p>
    <nav aria-label="Administration">
      <NavLink to="/admin" end>Upload review</NavLink>
      <NavLink to="/admin/resumable-uploads">Resumable uploads</NavLink>
      <NavLink to="/admin/library">Library status</NavLink>
      <NavLink to="/admin/service-status">Service status</NavLink>
      {podcastsEnabled && <NavLink to="/admin/podcasts">Podcast sources</NavLink>}
      <NavLink to="/admin/accounts">Account access</NavLink>
      <NavLink to="/admin/audiobook-reviews">Audiobook grouping review</NavLink>
      <NavLink to="/admin/suggestions">Outside suggestions</NavLink>
      <NavLink to="/admin/metadata">Music metadata review</NavLink>
      <NavLink to="/admin/artwork">Artwork review</NavLink>
    </nav>
    {managed&&pathname.toLowerCase().replace(/\/+$/,'')!=='/admin/library'?<ManagedAdminAvailability pathname={pathname}/>:<Outlet />}
  </section>;
}
