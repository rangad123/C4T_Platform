-- Rating is open to every admin and sub-admin, so the permission is gone.
DELETE FROM "permissions" WHERE "code" = 'rating.write';
