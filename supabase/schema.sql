-- ============================================================================
-- SUPABASE CLOUD SCHEMA: SMEazy Table Service Calling & Menu Sync
-- Run this inside the Supabase SQL Editor (https://supabase.com/dashboard)
-- ============================================================================

-- 1. Service Requests Table (Realtime Event Bus between Customer PWA & SMEazy POS)
CREATE TABLE IF NOT EXISTS public.service_requests (
    id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
    table_number INT NOT NULL CHECK (table_number > 0 AND table_number <= 500),
    request_type TEXT NOT NULL CHECK (request_type IN ('CALL_WAITER', 'REQUEST_BILL')),
    payment_method TEXT DEFAULT NULL CHECK (payment_method IN ('MPESA', 'CASH_CARD', NULL)),
    customer_note TEXT DEFAULT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACKNOWLEDGED', 'COMPLETED', 'CANCELLED')),
    created_at TIMESTAMPTZ DEFAULT now() NOT NULL,
    acknowledged_at TIMESTAMPTZ DEFAULT NULL
);

-- 2. Public Menu Items Table (Optional Cloud Mirror of SMEazy Inventory/Menu for "View Menu")
CREATE TABLE IF NOT EXISTS public.public_menu_items (
    id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
    pos_item_id TEXT UNIQUE,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    description TEXT,
    price_kes NUMERIC(10, 2) NOT NULL,
    is_available BOOLEAN DEFAULT true NOT NULL,
    image_url TEXT,
    updated_at TIMESTAMPTZ DEFAULT now() NOT NULL
);

-- 3. Enable Row Level Security (RLS)
ALTER TABLE public.service_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.public_menu_items ENABLE ROW LEVEL SECURITY;

-- 4. RLS Policies for service_requests
CREATE POLICY "Allow anonymous customers to insert table requests"
ON public.service_requests
FOR INSERT
TO anon
WITH CHECK (true);

CREATE POLICY "Allow SMEazy POS to read and update service requests"
ON public.service_requests
FOR ALL
TO anon, authenticated
USING (true)
WITH CHECK (true);

-- 5. RLS Policies for public_menu_items
CREATE POLICY "Allow anyone to read available menu items"
ON public.public_menu_items
FOR SELECT
TO anon, authenticated
USING (is_available = true);

CREATE POLICY "Allow POS to sync menu items"
ON public.public_menu_items
FOR ALL
TO anon, authenticated
USING (true)
WITH CHECK (true);

-- 6. Seed Sample Kenyan Outdoor Restaurant Menu Items (Fallback / Initial Data)
INSERT INTO public.public_menu_items (pos_item_id, name, category, description, price_kes, is_available)
VALUES
    ('ITEM-001', 'Choma Platter (Goat 1Kg)', 'From the Grill', 'Slow-roasted mbuzi choma served with kachumbari and charred lemon.', 1800.00, true),
    ('ITEM-002', 'Kienyeji Chicken Wet Fry (Half)', 'Main Courses', 'Free-range chicken simmered in rich tomato, coriander, and ginger gravy.', 1400.00, true),
    ('ITEM-003', 'Whole Tilapia Fry', 'Main Courses', 'Crispy Lake Victoria tilapia served with ugali and traditional greens (managu).', 1350.00, true),
    ('ITEM-004', 'Masala Chips', 'Sides & Bites', 'Hand-cut fries tossed in tangy masala sauce and fresh dhania.', 450.00, true),
    ('ITEM-005', 'Beef Samosas (Pair)', 'Sides & Bites', 'Crispy pastry triangles stuffed with spiced minced beef and lime.', 300.00, true),
    ('ITEM-006', 'Fresh Dawa Cocktail / Mocktail', 'Drinks & Refreshments', 'Hot or iced Kenyan classic with honey, lime, ginger, and crushed ice.', 400.00, true),
    ('ITEM-007', 'Tusker Lager (500ml)', 'Drinks & Refreshments', 'Chilled local lager.', 350.00, true),
    ('ITEM-008', 'Fresh Passion Juice (Glass)', 'Drinks & Refreshments', '100% freshly pressed sweet yellow passion fruit.', 300.00, true)
ON CONFLICT (pos_item_id) DO NOTHING;

-- 7. CRITICAL: Add service_requests to Supabase Realtime Publication
ALTER PUBLICATION supabase_realtime ADD TABLE public.service_requests;
