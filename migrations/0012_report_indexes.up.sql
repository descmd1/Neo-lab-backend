-- 0012 report index (Prompt 8, D-067). One index, no table, column or data change, and no change to
-- any stock event or projection.
--
-- The period reports look up, for every sale in the period, whether a sale_void reverses it
-- (reverses_event_id = the sale's id). No index serves that lookup, so PostgreSQL scans the whole
-- stock_event table for it. A partial index holds only the void rows, so it stays tiny. The
-- period range itself is already served by stock_event_occurred_idx (0005); a second
-- (business, type, occurred_at) index was measured and gave no further gain, so it was not added.
-- The measured plans are in DECISION_LOG D-067 and test/integration/reports-performance.test.ts.

CREATE INDEX stock_event_reverses_idx ON stock_event (business_id, reverses_event_id)
  WHERE reverses_event_id IS NOT NULL;
