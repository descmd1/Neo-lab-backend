-- 0019 remember the temporary password, to refuse it for good (decision D-085).
--
-- One Argon2id hash per directly created account, of the password as it LOOKS (see
-- password-lookalike.ts). It is only compared against; nobody signs in with it. It is kept for the
-- life of the account and no other password history exists. No backfill: an account still on its
-- temporary password has that hash in password_hash, and the application copies it here when the
-- password is first replaced.

ALTER TABLE app_user ADD COLUMN temporary_password_hash text;
