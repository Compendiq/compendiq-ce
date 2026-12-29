-- A user's own space selection is a grant that Confluence justified when it was
-- made. Record that, so sync can recheck it and end it with the Confluence access.
--
-- confluence_verified_at      last time the user's own token could see the space.
--                             NULL = the grant does not depend on Confluence
--                             (administrator, group and OIDC grants); sync never
--                             removes those. Writers that do not know the column
--                             therefore create grants sync leaves alone.
-- confluence_unverified_since first failed check since the last successful one.
ALTER TABLE space_role_assignments
  ADD COLUMN IF NOT EXISTS confluence_verified_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS confluence_unverified_since TIMESTAMPTZ;

-- Existing rows do not say who made them. A selection is always a direct
-- editor grant of a user with Confluence credentials on a non-local space, and
-- an administrator's grant leaves an audit event with its id: ROLE_ASSIGNED
-- (space roles) or ADMIN_ACTION on a role_assignment (Enterprise role admin).
UPDATE space_role_assignments sra
   SET confluence_verified_at = NOW()
 WHERE sra.confluence_verified_at IS NULL
   AND sra.principal_type = 'user'
   AND sra.role_id IN (SELECT id FROM roles WHERE name = 'editor')
   AND EXISTS (
     SELECT 1 FROM user_settings us
      WHERE us.user_id::TEXT = sra.principal_id
        AND us.confluence_url IS NOT NULL AND us.confluence_pat IS NOT NULL
   )
   AND NOT EXISTS (
     SELECT 1 FROM spaces s WHERE s.space_key = sra.space_key AND s.source = 'local'
   )
   AND NOT EXISTS (
     SELECT 1 FROM audit_log a
      WHERE a.action = 'ROLE_ASSIGNED' AND a.metadata->>'assignmentId' = sra.id::TEXT
   )
   AND NOT EXISTS (
     SELECT 1 FROM audit_log a
      WHERE a.action = 'ADMIN_ACTION' AND a.resource_type = 'role_assignment'
        AND a.resource_id = sra.id::TEXT
   );
