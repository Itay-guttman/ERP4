import type { ModuleDef } from '@erp4/entities';
import { L, bool, date, email, longtext, money, phone, ref, status, text } from './defs.ts';

export const crm: ModuleDef = {
  key: 'crm',
  label: L('CRM', 'CRM'),
  summary: L(
    'לידים, הזדמנויות ופעילויות מול לקוחות',
    'Leads, opportunities and customer activities',
  ),
  entities: [
    {
      name: 'crm.lead',
      module: 'crm',
      label: L('ליד', 'Lead'),
      plural: L('לידים', 'Leads'),
      display: 'name',
      fields: [
        text('name', 'שם', 'Name', { required: true }),
        text('company_name', 'חברה', 'Company'),
        email('email', 'אימייל', 'Email'),
        phone('phone', 'טלפון', 'Phone'),
        status('source', 'מקור', 'Source', [
          ['website', 'אתר', 'Website'],
          ['referral', 'הפניה', 'Referral'],
          ['event', 'אירוע', 'Event'],
          ['outbound', 'פנייה יזומה', 'Outbound'],
          ['other', 'אחר', 'Other'],
        ]),
        status('status', 'סטטוס', 'Status', [
          ['new', 'חדש', 'New'],
          ['contacted', 'נוצר קשר', 'Contacted'],
          ['qualified', 'מתאים', 'Qualified'],
          ['lost', 'לא רלוונטי', 'Lost'],
        ]),
        longtext('notes', 'הערות', 'Notes', { list: false }),
      ],
    },
    {
      name: 'crm.opportunity',
      module: 'crm',
      label: L('הזדמנות', 'Opportunity'),
      plural: L('הזדמנויות', 'Opportunities'),
      display: 'title',
      fields: [
        text('title', 'כותרת', 'Title', { required: true }),
        ref('customer_id', 'לקוח', 'Customer', 'ar.customer'),
        ref('lead_id', 'ליד', 'Lead', 'crm.lead'),
        money('amount', 'סכום', 'Amount'),
        status('stage', 'שלב', 'Stage', [
          ['discovery', 'בירור צרכים', 'Discovery'],
          ['proposal', 'הצעת מחיר', 'Proposal'],
          ['negotiation', 'משא ומתן', 'Negotiation'],
          ['won', 'נסגר בהצלחה', 'Won'],
          ['lost', 'אבד', 'Lost'],
        ]),
        date('expected_close', 'צפי סגירה', 'Expected close'),
        longtext('notes', 'הערות', 'Notes', { list: false }),
      ],
    },
    {
      name: 'crm.activity',
      module: 'crm',
      label: L('פעילות', 'Activity'),
      plural: L('פעילויות', 'Activities'),
      display: 'subject',
      fields: [
        text('subject', 'נושא', 'Subject', { required: true }),
        status('kind', 'סוג', 'Kind', [
          ['call', 'שיחה', 'Call'],
          ['meeting', 'פגישה', 'Meeting'],
          ['email', 'אימייל', 'Email'],
          ['task', 'משימה', 'Task'],
        ]),
        date('due_date', 'תאריך יעד', 'Due date'),
        bool('done', 'בוצע', 'Done'),
        ref('opportunity_id', 'הזדמנות', 'Opportunity', 'crm.opportunity'),
        ref('customer_id', 'לקוח', 'Customer', 'ar.customer'),
        longtext('notes', 'הערות', 'Notes', { list: false }),
      ],
    },
  ],
};
