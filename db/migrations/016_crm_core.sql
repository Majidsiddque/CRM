-- ============================================================================
-- Core CRM: richer leads, student profiles, courses & batches, fees.
-- Every new table is institute-scoped through apply_tenant_table_security
-- (RLS enabled + forced, inst_isolation policy, institute_id index, grants).
-- Money is stored in paise (BIGINT) to avoid rounding errors.
-- ============================================================================

-- ---------------------------------------------------------------- courses
ALTER TABLE public.courses ADD COLUMN IF NOT EXISTS fee_paise BIGINT CHECK (fee_paise >= 0);
ALTER TABLE public.courses ADD COLUMN IF NOT EXISTS duration VARCHAR(60);
ALTER TABLE public.courses ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;

-- ---------------------------------------------------------------- batches
CREATE TABLE IF NOT EXISTS public.batches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institute_id UUID NOT NULL REFERENCES public.institutes(id),
    course_id UUID NOT NULL REFERENCES public.courses(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    timing VARCHAR(100),
    start_date DATE,
    capacity INTEGER CHECK (capacity > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT public.apply_tenant_table_security('public', 'batches', 'SELECT, INSERT, UPDATE, DELETE');
CREATE INDEX IF NOT EXISTS idx_batches_course ON public.batches (course_id);

-- ---------------------------------------------------------------- students
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS phone VARCHAR(20);
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS email VARCHAR(160);
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS guardian_name VARCHAR(100);
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS guardian_phone VARCHAR(20);
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS date_of_birth DATE;
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS batch_id UUID REFERENCES public.batches(id) ON DELETE SET NULL;
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- ---------------------------------------------------------------- leads (enquiries)
-- stage: 0 New, 1 Contacted, 2 Counselling / demo, 3 Admitted. Lost leads keep
-- their stage and get lost_at + lost_reason.
ALTER TABLE public.enquiries ADD COLUMN IF NOT EXISTS phone VARCHAR(20);
ALTER TABLE public.enquiries ADD COLUMN IF NOT EXISTS email VARCHAR(160);
ALTER TABLE public.enquiries ADD COLUMN IF NOT EXISTS source VARCHAR(40) NOT NULL DEFAULT 'Walk-in';
ALTER TABLE public.enquiries ADD COLUMN IF NOT EXISTS next_follow_up DATE;
ALTER TABLE public.enquiries ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE public.enquiries ADD COLUMN IF NOT EXISTS lost_at TIMESTAMPTZ;
ALTER TABLE public.enquiries ADD COLUMN IF NOT EXISTS lost_reason VARCHAR(200);
ALTER TABLE public.enquiries ADD COLUMN IF NOT EXISTS student_id UUID REFERENCES public.students(id) ON DELETE SET NULL;
ALTER TABLE public.enquiries ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS idx_enquiries_follow_up ON public.enquiries (institute_id, next_follow_up);

CREATE TABLE IF NOT EXISTS public.lead_activities (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institute_id UUID NOT NULL REFERENCES public.institutes(id),
    enquiry_id UUID NOT NULL REFERENCES public.enquiries(id) ON DELETE CASCADE,
    kind VARCHAR(20) NOT NULL CHECK (kind IN ('note', 'call', 'whatsapp', 'visit', 'stage', 'follow_up')),
    body TEXT NOT NULL,
    created_by UUID,
    created_by_name VARCHAR(120),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT public.apply_tenant_table_security('public', 'lead_activities', 'SELECT, INSERT, DELETE');
CREATE INDEX IF NOT EXISTS idx_lead_activities_enquiry ON public.lead_activities (enquiry_id, created_at DESC);

-- ---------------------------------------------------------------- fees
CREATE TABLE IF NOT EXISTS public.fee_plans (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institute_id UUID NOT NULL REFERENCES public.institutes(id),
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE RESTRICT,
    title VARCHAR(120) NOT NULL,
    total_paise BIGINT NOT NULL CHECK (total_paise > 0),
    discount_paise BIGINT NOT NULL DEFAULT 0 CHECK (discount_paise >= 0 AND discount_paise <= total_paise),
    created_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT public.apply_tenant_table_security('public', 'fee_plans', 'SELECT, INSERT, UPDATE, DELETE');
CREATE INDEX IF NOT EXISTS idx_fee_plans_student ON public.fee_plans (student_id);

CREATE TABLE IF NOT EXISTS public.fee_installments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institute_id UUID NOT NULL REFERENCES public.institutes(id),
    fee_plan_id UUID NOT NULL REFERENCES public.fee_plans(id) ON DELETE CASCADE,
    due_date DATE NOT NULL,
    amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
SELECT public.apply_tenant_table_security('public', 'fee_installments', 'SELECT, INSERT, UPDATE, DELETE');
CREATE INDEX IF NOT EXISTS idx_fee_installments_plan ON public.fee_installments (fee_plan_id, due_date);

-- Payments are financial records: never deleted, only voided (ADMIN).
CREATE TABLE IF NOT EXISTS public.fee_payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institute_id UUID NOT NULL REFERENCES public.institutes(id),
    student_id UUID NOT NULL REFERENCES public.students(id) ON DELETE RESTRICT,
    fee_plan_id UUID REFERENCES public.fee_plans(id) ON DELETE RESTRICT,
    receipt_no INTEGER NOT NULL CHECK (receipt_no > 0),
    amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
    mode VARCHAR(20) NOT NULL CHECK (mode IN ('Cash', 'UPI', 'Card', 'Bank transfer', 'Cheque', 'Online')),
    reference VARCHAR(100),
    paid_on DATE NOT NULL DEFAULT CURRENT_DATE,
    notes TEXT,
    received_by UUID,
    received_by_name VARCHAR(120),
    voided_at TIMESTAMPTZ,
    void_reason VARCHAR(200),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (institute_id, receipt_no)
);
SELECT public.apply_tenant_table_security('public', 'fee_payments', 'SELECT, INSERT, UPDATE');
CREATE INDEX IF NOT EXISTS idx_fee_payments_student ON public.fee_payments (student_id, paid_on DESC);
CREATE INDEX IF NOT EXISTS idx_fee_payments_paid_on ON public.fee_payments (institute_id, paid_on DESC);
