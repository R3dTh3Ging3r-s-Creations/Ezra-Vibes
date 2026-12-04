import type { ReactNode } from 'react';
import {useLocation} from 'react-router-dom';
import { MemberRoute,UploadMemberRoute } from './MemberRoute';
import {usePlayback} from '../music/PlaybackProvider';
import {managedAdminMode} from '../admin/managed-admin-mode';
export function AdminRoute({ children }: { children: ReactNode }) {
  const {pathname}=useLocation();
  const {memberAccess}=usePlayback();
  if(!managedAdminMode(memberAccess?.session)&&pathname.toLowerCase().replace(/\/+$/,'')==='/admin/artwork')return <UploadMemberRoute admin>{children}</UploadMemberRoute>;
  return <MemberRoute admin>{children}</MemberRoute>;
}
