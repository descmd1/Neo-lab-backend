-- 0016 staff accounts created directly by an owner or admin (decision D-073).
--
-- An owner (or admin, for staff) can now create a person's account directly with a temporary
-- password, instead of sending an invite code. Such an account must choose its own password before
-- it can do anything else: the API refuses every business route except GET /me and
-- POST /auth/change-password until it has (403 password_change_required).

ALTER TABLE app_user ADD COLUMN must_change_password boolean NOT NULL DEFAULT false;
