-- Reverses 0009_count_review. Confirmed reviews already posted their stock as ordinary `count`
-- events, which stay (stock_event is append-only); only the review records and their guard go.
DROP INDEX stock_event_one_count_per_review_line;

DROP TRIGGER count_review_line_no_truncate ON count_review_line;
DROP TRIGGER count_review_line_guard ON count_review_line;
DROP TABLE count_review_line;
DROP FUNCTION guard_count_review_line();

DROP TRIGGER count_review_no_truncate ON count_review;
DROP TRIGGER count_review_guard_update_delete ON count_review;
DROP TABLE count_review;
DROP FUNCTION guard_count_review_change();
