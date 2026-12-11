-- DELIBERATE LEAK FOR CI DEMONSTRATION ONLY. DO NOT MERGE.
-- Turns off institute row-level security on people so one institute can read
-- another's rows. The required data separation tests must fail on this branch.
ALTER TABLE public.people NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.people DISABLE ROW LEVEL SECURITY;
