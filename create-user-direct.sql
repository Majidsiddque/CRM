-- Create test admin user directly in the database
-- This bypasses the argon2 issue

-- Insert user
INSERT INTO users (id, email, full_name, password_hash, is_active)
VALUES (
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    'admin@crm.test',
    'Test Admin',
    '$argon2id$v=19$m=19456,t=2,p=1$ffc121a2210958bf74e5a8$ffc121a2210958bf74e5a874668f3d978d24b6a8241496ccff3c0ea245e4f126',
    true
)
ON CONFLICT (email) DO UPDATE SET
    password_hash = EXCLUDED.password_hash,
    is_active = true;

-- Create institute membership (ADMIN role for Institute A)
INSERT INTO institute_memberships (id, user_id, institute_id, role, is_active)
VALUES (
    'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    '11111111-1111-1111-1111-111111111111',
    'ADMIN',
    true
)
ON CONFLICT (user_id, institute_id) DO UPDATE SET
    role = 'ADMIN',
    is_active = true;

-- Display the created user
SELECT 
    u.email,
    u.full_name,
    u.is_active,
    im.role,
    i.name as institute_name
FROM users u
JOIN institute_memberships im ON u.id = im.user_id
JOIN institutes i ON im.institute_id = i.id
WHERE u.email = 'admin@crm.test';
