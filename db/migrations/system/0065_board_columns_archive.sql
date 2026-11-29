-- 0065: monday-style boards. Tasks and sub-items are archived (and restored), never deleted;
-- added columns can be People (an employee) and are archived and restored the same way.

alter table proj.task add column archived_at timestamptz;
alter table proj.subtask add column archived_at timestamptz;

alter table ui.custom_field drop constraint custom_field_type_check;
alter table ui.custom_field add constraint custom_field_type_check
  check (type in ('text', 'longtext', 'number', 'money', 'date', 'checkbox', 'status', 'email',
                  'phone', 'url', 'rating', 'people'));
alter table ui.custom_field add column archived_at timestamptz;
