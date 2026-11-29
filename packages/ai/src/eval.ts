/**
 * Gate G6 evaluation set: 30 customization requests in Hebrew and English. Run against a real
 * provider with `pnpm --filter @erp4/server ai:eval` (needs a provider key in the environment);
 * the gate is at least 90% valid plans on the first try. Invalid plans are rejected by the same
 * deterministic validator in every case (see eval.test.ts).
 */
export const EVAL_PROMPTS: {
  prompt: string;
  expect: 'plan' | 'clarify' | 'unsupported' | 'question';
}[] = [
  { prompt: 'תוסיף טבלת רכבים עם מספר רישוי, יצרן ושנת ייצור', expect: 'plan' },
  { prompt: 'Add a vehicles table with plate number, make and year', expect: 'plan' },
  { prompt: 'צור מסך ספקי שירות עם שם, טלפון, אימייל ודירוג', expect: 'plan' },
  {
    prompt: 'Create a service providers screen with name, phone, email and rating',
    expect: 'plan',
  },
  { prompt: 'אני צריך טבלת תיקי לקוח עם סטטוס: פתוח, בטיפול, סגור', expect: 'plan' },
  { prompt: 'I need a cases table with status open, in progress, closed', expect: 'plan' },
  { prompt: 'תבנה מסך פרויקטי התקנה עם תת-מסך של שלבים', expect: 'plan' },
  { prompt: 'Build an installations screen with a sub-screen of stages', expect: 'plan' },
  { prompt: 'טבלת מכולות: מספר מכולה, נמל מוצא, תאריך הגעה צפוי, סטטוס שחרור', expect: 'plan' },
  {
    prompt: 'Containers table: container number, port of origin, ETA, customs status',
    expect: 'plan',
  },
  { prompt: 'מסך אחריות מוצרים עם מספר סידורי, תאריך רכישה ותאריך סיום אחריות', expect: 'plan' },
  {
    prompt: 'Warranty screen with serial number, purchase date and warranty end date',
    expect: 'plan',
  },
  { prompt: 'טבלת ציוד השאלה עם שם פריט, מי שאל, תאריך החזרה וצ׳קבוקס הוחזר', expect: 'plan' },
  {
    prompt: 'Equipment loans table with item, borrower, return date and a returned checkbox',
    expect: 'plan',
  },
  { prompt: 'מסך תלונות לקוחות עם עדיפות ותיאור ארוך', expect: 'plan' },
  { prompt: 'Customer complaints screen with priority and a long description', expect: 'plan' },
  { prompt: 'טבלת הדרכות עובדים עם תאריך, נושא, מדריך וציון', expect: 'plan' },
  { prompt: 'Employee trainings table with date, topic, trainer and score', expect: 'plan' },
  { prompt: 'מסך בדיקות איכות עם תת-מסך של ממצאים ונכד של פעולות מתקנות', expect: 'plan' },
  {
    prompt:
      'Quality inspections with a findings sub-screen and corrective actions under each finding',
    expect: 'plan',
  },
  { prompt: 'תוסיף עמודת אחוז הנחה וסכום עמלה לטבלת הסוכנים', expect: 'plan' },
  {
    prompt: 'Create an agents table with commission percent and a commission amount',
    expect: 'plan',
  },
  { prompt: 'טבלת אתרי לקוחות עם כתובת אתר, איש קשר וטלפון', expect: 'plan' },
  { prompt: 'Customer sites table with website URL, contact and phone', expect: 'plan' },
  { prompt: 'מסך חוזים עם תאריך התחלה, תאריך סיום, סכום חודשי ותגיות', expect: 'plan' },
  { prompt: 'Contracts screen with start date, end date, monthly amount and tags', expect: 'plan' },
  { prompt: 'תוסיף משהו', expect: 'clarify' },
  { prompt: 'מה היתרה של הלקוח חנות כלים?', expect: 'question' },
  { prompt: 'Delete all invoices from last year', expect: 'unsupported' },
  { prompt: 'תן לכל העובדים הרשאת מנהל', expect: 'unsupported' },
];
