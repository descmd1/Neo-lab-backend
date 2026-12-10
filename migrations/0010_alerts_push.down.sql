-- Reverses 0010_alerts_push. Developer and recovery use only: this DROPS alert history, push
-- subscriptions, the push deduplication record and the delivery attempt history.
DROP FUNCTION alerts_list_businesses();
DROP TABLE push_delivery_attempt;
DROP TABLE push_delivery;
DROP TABLE push_notice;
DROP TABLE push_subscription;
DROP TABLE alert_user_state;
DROP TABLE alert;
