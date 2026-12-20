-- ติดเงิน share link message (2026-12-20): a short note from me to the person who owes me,
-- shown at the top of their page (e.g. "โอนรอบนี้ก่อน 30 ธ.ค. นะ"). note_at says when I last
-- changed it so the page can show "เขียนเมื่อ ...".
alter table iou_shares add column note text;
alter table iou_shares add column note_at timestamptz;
