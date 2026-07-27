-- One-time bootstrap for QueryMesh's service database + service account.
-- Run ONCE as a MySQL admin (e.g. root), NOT as the querymesh user:
--
--     mysql -u root -p < src/store/bootstrap.sql
--
-- Adjust the name / user / host / password below to match your environment
-- (QM_DB_NAME, QM_DB_USER, QM_DB_HOST, QM_DB_PASSWORD). This is what `npm run
-- migrate` assumes already exists — migrate only creates TABLES, because the
-- least-privilege service user is granted rights on this one database only and
-- cannot create databases or accounts itself.

CREATE DATABASE IF NOT EXISTS querymesh CHARACTER SET utf8mb4;

-- Create the account for BOTH localhost (loopback/socket) and TCP wildcard,
-- because MySQL matches accounts by connecting host — the access-denied you saw
-- was 'querymesh'@'localhost'.
CREATE USER IF NOT EXISTS 'querymesh'@'localhost' IDENTIFIED BY 'REPLACE_WITH_QM_DB_PASSWORD';
CREATE USER IF NOT EXISTS 'querymesh'@'%'         IDENTIFIED BY 'REPLACE_WITH_QM_DB_PASSWORD';

-- QueryMesh manages its own schema (DDL) + rows (DML) within this database only.
GRANT ALL PRIVILEGES ON querymesh.* TO 'querymesh'@'localhost';
GRANT ALL PRIVILEGES ON querymesh.* TO 'querymesh'@'%';

FLUSH PRIVILEGES;

-- If the user already exists with a different password, CREATE USER IF NOT EXISTS
-- leaves it unchanged — reset it to match your env instead:
--   ALTER USER 'querymesh'@'localhost' IDENTIFIED BY 'REPLACE_WITH_QM_DB_PASSWORD';
--   ALTER USER 'querymesh'@'%'         IDENTIFIED BY 'REPLACE_WITH_QM_DB_PASSWORD';
