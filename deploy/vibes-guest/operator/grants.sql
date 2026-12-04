-- Run as migration owner after creating the deployment-specific LOGIN separately.
GRANT CONNECT ON DATABASE :database TO vibes_web_auth;
GRANT USAGE ON SCHEMA vibes_auth,public TO vibes_web_auth;
GRANT SELECT(id,issuer,subject,role) ON public.profiles TO vibes_web_auth;
GRANT SELECT ON vibes_auth.accounts,vibes_auth.principals,vibes_auth.audit TO vibes_web_auth;
GRANT SELECT,INSERT,UPDATE,DELETE ON vibes_auth.contexts,vibes_auth.sessions,vibes_auth.throttles TO vibes_web_auth;
GRANT EXECUTE ON FUNCTION vibes_auth.make_guest(uuid),
   vibes_auth.edit_account(text,text,text,uuid,integer,text,text,uuid),
   vibes_auth.edit_account(text,text,text,uuid,integer,text,text,uuid,text),
   vibes_auth.edit_contact(text,text,integer,text,text,uuid) TO vibes_web_auth;
GRANT SELECT (singleton, enabled, revision) ON vibes_auth.guest_access TO vibes_web_auth;
GRANT EXECUTE ON FUNCTION vibes_auth.set_guest_access(text,text,integer,boolean) TO vibes_web_auth;
GRANT EXECUTE ON FUNCTION vibes_auth.prepare_welcome(text,text,uuid,integer,uuid),
  vibes_auth.finish_welcome(uuid,uuid) TO vibes_web_auth;
GRANT EXECUTE ON FUNCTION vibes_auth.delete_account(text,text,uuid,integer,text,uuid) TO vibes_web_auth;
