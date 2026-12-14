-- Migration 017: attendance register, team management and tasks.
--
-- Attendance
--   - attendance_devices links a biometric machine (by serial) to one institute.
--     The serial is unique across ALL institutes, so a machine can only ever be
--     linked once; the punches it sends are read only through this link.
--   - students.attendance_pin is the user PIN enrolled on the machine.
--   - attendance_marks holds manual marks (they win over punches for that day).
--   The global punches / raw_punches tables are unchanged.
--
-- Team
--   - SECURITY DEFINER functions owned by auth_executor, callable only by
--     auth_app_user, in the same style as auth_create_invitation (010): each one
--     verifies the actor's live session in the database and derives the
--     institute from it, never from client input.
--   - Admins cannot change their own membership, and an institute can never be
--     left without an active ADMIN. Deactivating a member revokes their sessions.
--
-- Tasks
--   - tasks: to-dos with a due date, priority and assignee, optionally linked to
--     a lead or a student.

-- ---------------------------------------------------------------------------
-- 1. Attendance
-- ---------------------------------------------------------------------------
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS attendance_pin VARCHAR(50);
CREATE UNIQUE INDEX IF NOT EXISTS uq_students_institute_attendance_pin
    ON public.students (institute_id, attendance_pin) WHERE attendance_pin IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.attendance_devices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institute_id UUID NOT NULL REFERENCES public.institutes(id),
    serial VARCHAR(100) NOT NULL,
    name VARCHAR(100) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_attendance_devices_serial UNIQUE (serial),
    CONSTRAINT chk_attendance_devices_serial CHECK (serial ~ '^[A-Za-z0-9._-]{3,100}$')
);
SELECT public.apply_tenant_table_security('public', 'attendance_devices', 'SELECT, INSERT, UPDATE, DELETE');

CREATE TABLE IF NOT EXISTS public.attendance_marks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institute_id UUID NOT NULL REFERENCES public.institutes(id),
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE CASCADE,
    day DATE NOT NULL,
    status VARCHAR(10) NOT NULL CHECK (status IN ('Present', 'Absent', 'Late', 'Leave')),
    note VARCHAR(300),
    marked_by UUID,
    marked_by_name VARCHAR(150),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_attendance_marks_student_day UNIQUE (institute_id, student_id, day)
);
SELECT public.apply_tenant_table_security('public', 'attendance_marks', 'SELECT, INSERT, UPDATE, DELETE');
CREATE INDEX IF NOT EXISTS idx_attendance_marks_institute_day ON public.attendance_marks (institute_id, day);

-- Reading a day's punches for a device goes by (device_serial, employee_pin, time).
CREATE INDEX IF NOT EXISTS idx_punches_device_pin_time
    ON public.punches (device_serial, employee_pin, corrected_time);

-- ---------------------------------------------------------------------------
-- 2. Tasks
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tasks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institute_id UUID NOT NULL REFERENCES public.institutes(id),
    title VARCHAR(200) NOT NULL CHECK (length(btrim(title)) > 0),
    notes VARCHAR(2000),
    due_date DATE,
    priority VARCHAR(10) NOT NULL DEFAULT 'Normal' CHECK (priority IN ('Low', 'Normal', 'High')),
    assigned_to UUID,
    assigned_to_name VARCHAR(150),
    lead_id UUID REFERENCES public.enquiries(id) ON DELETE SET NULL,
    student_id UUID REFERENCES public.students(id) ON DELETE SET NULL,
    done_at TIMESTAMPTZ,
    done_by_name VARCHAR(150),
    created_by UUID,
    created_by_name VARCHAR(150),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT public.apply_tenant_table_security('public', 'tasks', 'SELECT, INSERT, UPDATE, DELETE');
CREATE INDEX IF NOT EXISTS idx_tasks_institute_open_due ON public.tasks (institute_id, due_date) WHERE done_at IS NULL;

-- ---------------------------------------------------------------------------
-- 3. Team management (auth_executor SECURITY DEFINER functions)
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  EXECUTE format('GRANT auth_executor TO %I', current_user);
END
$$;

-- Handing a function to auth_executor needs auth_executor to hold CREATE on the
-- schema (PostgreSQL 15+ no longer gives it to everyone). Grant it only for this
-- migration; it is revoked again at the end of the file, in the same transaction.
GRANT CREATE ON SCHEMA public TO auth_executor;

-- Verified actor: returns the actor's institute and role, or raises 42501.
CREATE OR REPLACE FUNCTION public.auth_team_actor(p_actor_session_id UUID, p_actor_user_id UUID)
RETURNS TABLE (institute_id UUID, membership_id UUID, role VARCHAR(20))
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN QUERY
    SELECT s.institute_id, m.id, m.role
      FROM public.auth_sessions s
      JOIN public.users u ON u.id = s.user_id
      JOIN public.institute_memberships m
        ON m.id = s.membership_id AND m.user_id = u.id AND m.institute_id = s.institute_id
     WHERE s.id = p_actor_session_id
       AND s.user_id = p_actor_user_id
       AND s.revoked_at IS NULL
       AND s.expires_at > now()
       AND u.is_active = true
       AND m.is_active = true
     LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Forbidden: active session required' USING ERRCODE = '42501';
  END IF;
END;
$$;
ALTER FUNCTION public.auth_team_actor(UUID, UUID) OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_team_actor(UUID, UUID) FROM PUBLIC, app_user, auth_app_user;

-- Members of the actor's institute (any active member may list them).
CREATE OR REPLACE FUNCTION public.auth_list_institute_members(p_actor_session_id UUID, p_actor_user_id UUID)
RETURNS TABLE (
  membership_id UUID,
  user_id UUID,
  email VARCHAR(255),
  full_name VARCHAR(150),
  role VARCHAR(20),
  is_active BOOLEAN,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor RECORD;
BEGIN
  SELECT * INTO v_actor FROM public.auth_team_actor(p_actor_session_id, p_actor_user_id);
  RETURN QUERY
    SELECT m.id, u.id, u.email, u.full_name, m.role, (m.is_active AND u.is_active), u.last_login_at, m.created_at
      FROM public.institute_memberships m
      JOIN public.users u ON u.id = m.user_id
     WHERE m.institute_id = v_actor.institute_id
     ORDER BY (m.is_active AND u.is_active) DESC, u.full_name;
END;
$$;
ALTER FUNCTION public.auth_list_institute_members(UUID, UUID) OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_list_institute_members(UUID, UUID) FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_list_institute_members(UUID, UUID) TO auth_app_user;

-- Pending (unused, unexpired, not revoked) invitations: ADMIN only.
CREATE OR REPLACE FUNCTION public.auth_list_pending_invitations(p_actor_session_id UUID, p_actor_user_id UUID)
RETURNS TABLE (
  id UUID,
  email VARCHAR(255),
  role VARCHAR(20),
  invited_by_name VARCHAR(150),
  created_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor RECORD;
BEGIN
  SELECT * INTO v_actor FROM public.auth_team_actor(p_actor_session_id, p_actor_user_id);
  IF v_actor.role <> 'ADMIN' THEN
    RAISE EXCEPTION 'Forbidden: ADMIN required' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.institute_id', v_actor.institute_id::TEXT, true);
  RETURN QUERY
    SELECT i.id, i.email, i.role, u.full_name, i.created_at, i.expires_at
      FROM public.auth_invitations i
      LEFT JOIN public.users u ON u.id = i.invited_by_user_id
     WHERE i.institute_id = v_actor.institute_id
       AND i.consumed_at IS NULL
       AND i.revoked_at IS NULL
       AND i.expires_at > now()
     ORDER BY i.created_at DESC;
END;
$$;
ALTER FUNCTION public.auth_list_pending_invitations(UUID, UUID) OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_list_pending_invitations(UUID, UUID) FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_list_pending_invitations(UUID, UUID) TO auth_app_user;

-- Cancel a pending invitation: ADMIN only. Returns true when one was cancelled.
CREATE OR REPLACE FUNCTION public.auth_revoke_invitation(p_actor_session_id UUID, p_actor_user_id UUID, p_invitation_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor RECORD;
  v_count INTEGER;
BEGIN
  SELECT * INTO v_actor FROM public.auth_team_actor(p_actor_session_id, p_actor_user_id);
  IF v_actor.role <> 'ADMIN' THEN
    RAISE EXCEPTION 'Forbidden: ADMIN required' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.institute_id', v_actor.institute_id::TEXT, true);
  UPDATE public.auth_invitations
     SET revoked_at = now()
   WHERE auth_invitations.id = p_invitation_id
     AND auth_invitations.institute_id = v_actor.institute_id
     AND auth_invitations.consumed_at IS NULL
     AND auth_invitations.revoked_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count > 0;
END;
$$;
ALTER FUNCTION public.auth_revoke_invitation(UUID, UUID, UUID) OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_revoke_invitation(UUID, UUID, UUID) FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_revoke_invitation(UUID, UUID, UUID) TO auth_app_user;

-- Change a member's role and/or active flag: ADMIN only.
-- Returns the updated row; no row when the membership is not in the actor's institute.
CREATE OR REPLACE FUNCTION public.auth_update_member(
  p_actor_session_id UUID,
  p_actor_user_id UUID,
  p_membership_id UUID,
  p_role TEXT,
  p_is_active BOOLEAN
)
RETURNS TABLE (membership_id UUID, role VARCHAR(20), is_active BOOLEAN)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor RECORD;
  v_target RECORD;
  v_role VARCHAR(20);
  v_active BOOLEAN;
BEGIN
  SELECT * INTO v_actor FROM public.auth_team_actor(p_actor_session_id, p_actor_user_id);
  IF v_actor.role <> 'ADMIN' THEN
    RAISE EXCEPTION 'Forbidden: ADMIN required' USING ERRCODE = '42501';
  END IF;

  -- Lock this institute's memberships so two admins cannot demote each other at once.
  PERFORM 1 FROM public.institute_memberships m WHERE m.institute_id = v_actor.institute_id FOR UPDATE;

  SELECT m.id, m.role, m.is_active INTO v_target
    FROM public.institute_memberships m
   WHERE m.id = p_membership_id AND m.institute_id = v_actor.institute_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_target.id = v_actor.membership_id THEN
    RAISE EXCEPTION 'You cannot change your own access' USING ERRCODE = '22023';
  END IF;

  v_role := COALESCE(upper(btrim(p_role)), v_target.role);
  IF v_role NOT IN ('ADMIN', 'STAFF', 'VIEWER') THEN
    RAISE EXCEPTION 'Invalid role' USING ERRCODE = '22023';
  END IF;
  v_active := COALESCE(p_is_active, v_target.is_active);

  -- The actor is an active ADMIN and is never the target, so at least one active
  -- ADMIN always remains; this check guards future callers all the same.
  IF NOT EXISTS (
    SELECT 1 FROM public.institute_memberships m
     WHERE m.institute_id = v_actor.institute_id AND m.is_active AND m.role = 'ADMIN' AND m.id <> v_target.id
  ) AND NOT (v_active AND v_role = 'ADMIN') THEN
    RAISE EXCEPTION 'An institute needs at least one active admin' USING ERRCODE = '22023';
  END IF;

  UPDATE public.institute_memberships m
     SET role = v_role, is_active = v_active, updated_at = now()
   WHERE m.id = v_target.id;

  IF NOT v_active THEN
    UPDATE public.auth_sessions s
       SET revoked_at = now(), revoked_reason = 'membership_deactivated'
     WHERE s.membership_id = v_target.id AND s.revoked_at IS NULL;
  END IF;

  RETURN QUERY SELECT v_target.id, v_role, v_active;
END;
$$;
ALTER FUNCTION public.auth_update_member(UUID, UUID, UUID, TEXT, BOOLEAN) OWNER TO auth_executor;
REVOKE ALL ON FUNCTION public.auth_update_member(UUID, UUID, UUID, TEXT, BOOLEAN) FROM PUBLIC, app_user;
GRANT EXECUTE ON FUNCTION public.auth_update_member(UUID, UUID, UUID, TEXT, BOOLEAN) TO auth_app_user;

-- Take back the temporary schema permission granted above.
REVOKE CREATE ON SCHEMA public FROM auth_executor;
