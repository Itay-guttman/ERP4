import type { ModuleDef } from '@erp4/entities';
import { L, date, email, longtext, phone, ref, status, text } from './defs.ts';

export const hr: ModuleDef = {
  key: 'hr',
  label: L('משאבי אנוש', 'HR'),
  summary: L('עובדים, מחלקות ובקשות חופשה', 'Employees, departments and leave requests'),
  entities: [
    {
      name: 'hr.employee',
      module: 'hr',
      label: L('עובד', 'Employee'),
      plural: L('עובדים', 'Employees'),
      display: 'full_name',
      fields: [
        text('full_name', 'שם מלא', 'Full name', { required: true }),
        text('employee_no', 'מספר עובד', 'Employee no.'),
        text('id_number', 'תעודת זהות', 'ID number', { list: false, sensitive: true }),
        email('email', 'אימייל', 'Email'),
        phone('phone', 'טלפון', 'Phone', { list: false }),
        ref('department_id', 'מחלקה', 'Department', 'hr.department'),
        text('job_title', 'תפקיד', 'Job title'),
        date('start_date', 'תחילת עבודה', 'Start date'),
        status('status', 'סטטוס', 'Status', [
          ['active', 'פעיל', 'Active'],
          ['on_leave', 'בחופשה', 'On leave'],
          ['left', 'עזב', 'Left'],
        ]),
      ],
    },
    {
      name: 'hr.department',
      module: 'hr',
      label: L('מחלקה', 'Department'),
      plural: L('מחלקות', 'Departments'),
      display: 'name',
      fields: [text('name', 'שם', 'Name', { required: true }), text('code', 'קוד', 'Code')],
    },
    {
      name: 'hr.leave_request',
      module: 'hr',
      label: L('בקשת חופשה', 'Leave request'),
      plural: L('בקשות חופשה', 'Leave requests'),
      display: 'from_date',
      fields: [
        ref('employee_id', 'עובד', 'Employee', 'hr.employee', { required: true }),
        status('kind', 'סוג', 'Kind', [
          ['vacation', 'חופשה', 'Vacation'],
          ['sick', 'מחלה', 'Sick'],
          ['other', 'אחר', 'Other'],
        ]),
        date('from_date', 'מתאריך', 'From', { required: true }),
        date('to_date', 'עד תאריך', 'To', { required: true }),
        status('status', 'סטטוס', 'Status', [
          ['requested', 'הוגשה', 'Requested'],
          ['approved', 'אושרה', 'Approved'],
          ['rejected', 'נדחתה', 'Rejected'],
        ]),
        longtext('note', 'הערה', 'Note', { list: false }),
      ],
    },
  ],
};
