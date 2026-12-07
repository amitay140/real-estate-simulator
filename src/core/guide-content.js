/**
 * src/core/guide-content.js
 * Pure ES Module containing structured Pinui-Binui domain methodology,
 * state-machine transitions, due-diligence gates, worked spatial valuation scenarios,
 * searchable glossary entries, and live parameter snapshot helpers for Workspace 5 (/guide).
 *
 * Zero DOM dependencies, zero network dependencies, zero emojis.
 */

import { DEFAULT_STATE, calcIsraeliPurchaseTax, runSimulation } from './sim-engine.js';
import { computeSearchBreakEvenCeiling } from './yad2-parser.js';

export const GUIDE_SECTIONS = [
  {
    id: 'overview',
    num: '01',
    labelHe: 'מפת עבודה וסימולטור (טאב 1)',
    shortLabelHe: '1. מפת מערכת וסימולטור'
  },
  {
    id: 'pb-israel',
    num: '02',
    labelHe: 'פינוי-בינוי בישראל: מכונת מצבים וסיכונים',
    shortLabelHe: '2. פינוי-בינוי בישראל (7 שלבים)'
  },
  {
    id: 'ws3-ranker',
    num: '03',
    labelHe: 'טאב 3: סורק יד2, שמאות מרחבית ומדרג',
    shortLabelHe: '3. סורק ומדרג עסקאות (טאב 3)'
  },
  {
    id: 'ws4-complexes',
    num: '04',
    labelHe: 'טאב 4: חוקר מתחמי GIS וגושים/חלקות',
    shortLabelHe: '4. חוקר מתחמים GIS (טאב 4)'
  }
];

export const PB_LIFECYCLE_STAGES = [
  {
    step: 1,
    key: 'tenant_signatures',
    titleHe: 'התארגנות דיירים, עו"ד וחתימות',
    shortTitleHe: 'חתימות דיירים',
    badgeTone: 'indigo',
    typicalDurationHe: '1–3 שנים (ועוד המתנה ארוכה לתב"ע)',
    certaintyPct: 12,
    marketPriceCitedPct: 10,
    transitionConditionHe: 'רוב מיוחס של 66% במתחם (+ רוב כנדרש בכל בניין) לקידום יזם ותכנון — תביעת דייר סרבן אפשרית רק לאחר מתן תוקף לתב"ע (שלב 4)',
    stallStateHe: 'קיפאון חתימות (10+ שנים), סירוב סביר של קשישים 70+/75+ ללא חלופה כחוק, או הערת אזהרה של מאכער',
    riskMeters: { statutory: 92, overpaying: 35, delay: 95 },
    whatHappensHe:
      'הדיירים ממנים נציגות ועו"ד דיירים (במימון עתידי של היזם), מקיימים מכרז יזמים, חותמים על הסכם עקרונות ואוספים חתימות להשגת הרוב המיוחס בחוק (66% מבעלי הדירות במתחם ורוב מתאים בכל בניין, כאשר אכיפה משפטית נגד דייר סרבן מתאפשרת רק אחרי אישור תב"ע).',
    risksHe: [
      'סיכון זמנים קיצוני: פרויקט בשלב דיבורים או חתימות ללא תכנית מוגשת עלול לא להגיע לעלייה לקרקע לעולם.',
      'דיירים קשישים (70+ במועד החתימה הראשונה, ובעיקר 75+): ללא הצעת תמורת קשיש כחוק (שתי דירות קטנות, דיור מוגן או רכישה חלופית), סירוב הקשיש נחשב "סירוב סביר" ובולם תביעת דייר סרבן.',
      'מאכערים ("קבלני חתימות") מחתימים דיירים על בלעדיות עם הערת אזהרה בטאבו שמונעת מיזם רציני להיכנס.',
      'מבנה זכויות בלתי אפשרי כלכלית: כשאין מכפיל יח"ד או מגבלת גובה (קו טיסה/תמ"א 4), שום יזם לא יעבור תקן 21.'
    ],
    verifyDocsHe: [
      'שנת בנייה ברשות המסים (בניין מ-1980 ומטה לפני ת"י 413 לרעידות אדמה).',
      'נסח טאבו מרוכז: בדיקה שאין הערות אזהרה צולבות של יזמים מתחרים.',
      'מנגנון חלופות לדיירים קשישים (70+/75+) בהסכם היזם והתכנות מכפיל כלכלי בשטח החלקה.'
    ],
    appMappingHe: [
      'ניתוח תיאור המודעה (agy) מסווג טענות כ-early_talk, signatures או developer_selected.',
      'אם מוכר טוען במודעה ל"תב"ע מאושרת" אבל החלקה מחוץ ל-GIS קופצת אזהרת סתירה (mismatch).',
      'המדרג השמרני בטאב 3 מקצה כברירת מחדל אופק המתנה של 12 שנים לבניין ישן מחוץ ל-GIS ובודק IRR ללא פ"ב.'
    ],
    jumpTarget: {
      workspace: 'ranker',
      filter: 'old',
      labelHe: 'סנן מודעות ישנות מאומתות (טאב 3)'
    }
  },
  {
    step: 2,
    key: 'complex_declaration',
    titleHe: 'הכרזת מתחם והגשת תב"ע לוועדה',
    shortTitleHe: 'הכרזה ותב"ע בוועדה',
    badgeTone: 'indigo',
    typicalDurationHe: '2–4 שנים בוועדה המקומית/מחוזית',
    certaintyPct: 28,
    marketPriceCitedPct: 26,
    transitionConditionHe: 'עמידה בתקן 21 + קליטת תכנית בסף והמלצת מהנדס עיר',
    stallStateHe: 'קיצוץ קומות בוועדה שדוחף את רווח היזם מתחת לסף תקן 21 ועוצר תכנון',
    riskMeters: { statutory: 75, overpaying: 48, delay: 80 },
    whatHappensHe:
      'הרשות הממשלתית להתחדשות עירונית מכריזה על מתחם (24+ יח"ד, מסלול רשויות או מיסוי ליזמים). היזם מכין תב"ע מפורטת ודוח שמאי לפי תקן 21 (מהדורת 2022: שיעור רווח מזערי סביב ~14%–16% באזורי ביקוש במרכז, גבוה יותר בפריפריה) מול הוועדה המקומית והמחוזית.',
    risksHe: [
      'הוועדה עלולה לקצץ קומות מתמהיל הבנייה ולהוריד את רווח היזם מ-15% אל מתחת ל-12% — היזם מקפיא קידום.',
      'בניין בודד (תמ"א 38/2 או חלופת שקד) אינו מוכרז כ"מתחם פינוי-בינוי" (24+ יח"ד) ולכן לא מופיע בשכבת ה-GIS, ורגיש יותר לעצירת היתרים עירונית ולקריסת רווחיות מחניון תת-קרקעי.',
      'תחילת זיהום מחירי הסביבה ביד2 ורשות המסים: משקיעים קונים "ציפיית פ"ב" ומעלים עסקאות ישנות.',
      'שינוי מדיניות מוניציפלית (תוספת מ"ר, תקני חניה, הקצאות מבני ציבור) מאריך את הדיונים.'
    ],
    verifyDocsHe: [
      'מספר מתחם רשמי (MisparMitham), תאריך הכרזה רשמי ומספר תכנית במבא"ת.',
      'יחס מכפיל יח"ד (מוצע חלקי קיים): בגוש דן נדרש לרוב מכפיל 2.8x–4.0x לשמירת רווח תקן 21.',
      'היסטוריית עסקאות קומבינציה בחלקה או בגוש כסימן לכניסת יזם.'
    ],
    appMappingHe: [
      'טאב 4 (שלב 3: בהליך תכנוני) מרכז את המתחמים, מציג מכפיל יח"ד ומקשר ישירות למבא"ת ול-GovMap.',
      'טאב 3 מקצה אופק של 8 שנים למודעה בפוליגון בהליך GIS או עם אות קומבינציה.',
      'המודל המרחבי מסלק מראש עסקאות ישנות שנעשו אחרי T_taint (24 חודשים לפני ההכרזה או הקומבינציה).'
    ],
    jumpTarget: {
      workspace: 'complexes',
      stage: 'in_planning',
      labelHe: 'צפה במתחמים בהליך תכנוני (טאב 4)'
    }
  },
  {
    step: 3,
    key: 'plan_deposited',
    titleHe: 'הפקדת תב"ע ושלב התנגדויות הציבור',
    shortTitleHe: 'תב"ע מופקדת והתנגדויות',
    badgeTone: 'cyan',
    typicalDurationHe: '1–2 שנים (60 יום הפקדה + דיון בחוקר)',
    certaintyPct: 50,
    marketPriceCitedPct: 44,
    transitionConditionHe: 'דחיית התנגדויות, מילוי תנאי הוועדה ופרסום תוקף ברשומות',
    stallStateHe: 'חיתוך תמורות דיירים בתב"ע (+0 מ"ר במקום +12 מ"ר) או משיכת תכנית',
    riskMeters: { statutory: 52, overpaying: 60, delay: 62 },
    whatHappensHe:
      'הוועדה המחוזית (או הוותמ"ל) מפרסמת את התכנית להפקדה למשך 60 יום. שכנים, ועד פעולה או העירייה מגישים התנגדויות לגובה, צל, חניה או הקצאות ציבוריות, וחוקר ממונה מכריע לקראת אישור סופי.',
    risksHe: [
      'במרכז הערים הרשויות חותכות לעיתים את התמורה לדייר (מ-+25 מ"ר ל-+12 מ"ר או אף +0 מ"ר + ממ"ד בלבד).',
      'אם ההשוואה הכלכלית מניחה +12 או +25 מ"ר שאינם מאושרים בתב"ע, האפסייד המוצג מנופח.',
      'שלב שבו המוכרים מתחילים לכתוב "תכנית הופקדה — ממש לפני הריסה!" למרות שנותרו 5–7 שנים למפתח.'
    ],
    verifyDocsHe: [
      'סטטוס מדויק במסמכי מבא"ת: "הופקדה" לעומת "אישור סופי / תוקף".',
      'נספח הבינוי וטבלת התמורות לדיירים בהוראות התכנית.',
      'בדיקת שטח הדירה האמיתי ברשות המסים מול ההצהרה במודעת יד2.'
    ],
    appMappingHe: [
      'בורר תוספת המ"ר בטאב 3 (+0 / +12 / +25 מ"ר) מאפשר לבדוק בשנייה רגישות גם לתמורה של +0 מ"ר.',
      'שכבת ההגנה נגד ניפוח שטח ביד2 מקצצת שמרנית שטח חשוד (פער >= 25% מול חציון החלקה ברשות המסים).',
      'agy מחלץ את השלב הנטען במודעה ומבחין בין "בהפקדה" לבין טענות שווא על "מאושר".'
    ],
    jumpTarget: {
      workspace: 'ranker',
      filter: 'gis',
      labelHe: 'בדוק מודעות פוליגון GIS (טאב 3)'
    }
  },
  {
    step: 4,
    key: 'approved_pre_permit',
    titleHe: 'מתן תוקף לתב"ע — לפני היתר ("חלון הזהב")',
    shortTitleHe: 'חלון הזהב (מאושר לפני היתר)',
    badgeTone: 'emerald',
    typicalDurationHe: '2–3 שנים עד היתר + 3–4 שנים בנייה (סה"כ ~5–7 שנים)',
    certaintyPct: 78,
    marketPriceCitedPct: 48,
    transitionConditionHe: 'קבלת היתר בנייה מלא + ליווי בנקאי + חתימת רוב סופי של דיירים',
    stallStateHe: 'גילום יתר במחיר (>55% מפער ההשבחה) או מוקש בעלות (דייר מוגן / מושע)',
    riskMeters: { statutory: 26, overpaying: 72, delay: 45 },
    whatHappensHe:
      'התב"ע כבר אושרה סופית ופורסמה למתן תוקף ברשומות, הזכויות התכנוניות נעולות כחוק, וכאן נפתחת בפועל גם היכולת לאכוף תביעות דייר סרבן (בכפוף לזכויות דיירים קשישים). זהו לרוב המאזן הטוב ביותר בין ודאות תכנונית גבוהה לבין מחיר כניסה שעדיין לא סגר את כל הפער לדירה חדשה.',
    risksHe: [
      'מלכודת גילום יתר (Hope Value Overpay): מוכרים מתמחרים כבר 70%–90% משווי הדירה החדשה למרות המתנה של 6 שנים.',
      'דיירים קשישים (70+/75+) שטרם קיבלו חלופה סטטוטורית עלולים לעכב הוצאת היתר בסירוב סביר חוקי גם כשיש תב"ע ורוב של 66%+.',
      'מוקשים משפטיים במודעות "מציאה": דייר מוגן / דמי מפתח, זכות מגורים לכל החיים ללא שכירות או בעלות חלקית במושע.',
      'דירה גדולה מדי במחיר מלא שמכריחה מימון יקר או מאבדת פטור/מדרגת מס נמוכה.'
    ],
    verifyDocsHe: [
      'שנת מתן תוקף (ShnatMatanTokef) ואימות שסך היתרי הבנייה עדיין שווה 0.',
      'שווי רצפה ישן טהור מול המחיר המבוקש (האם נשאר לפחות 45% מהמרווח אצל הקונה).',
      'בדיקת טאבו לווידוא בעלות מלאה וריקה מדייר מוגן, וכן סטטוס חתימות כולל חלופות לדיירים קשישים.'
    ],
    appMappingHe: [
      'טאב 4 (שלב 1: מאושר לפני היתר — חלון הזהב) שם מתחמים אלו בראש הרשימה ובירוק.',
      'טאב 3 מקצה 6 שנים, מציף "אלפא שקטה" (חלקה מאושרת ב-GIS שלא אוזכרה ביד2), ומכמת Implied Hope Share.',
      'גילום פ"ב מעל 55% מוריד אוטומטית את ציון העסקה מ-A ל-B; דגל אדום חמור (אחרי סינון שלילות כגון "ללא דייר מוגן") מפיל ל-Tier 2.'
    ],
    jumpTarget: {
      workspace: 'complexes',
      stage: 'approved_pre_permit',
      labelHe: 'אתר מתחמי חלון הזהב (טאב 4)'
    }
  },
  {
    step: 5,
    key: 'phased_execution_permits',
    titleHe: 'מימוש שלבי והיתרי בנייה לתתי-מתחם',
    shortTitleHe: 'מימוש שלבי והיתרים',
    badgeTone: 'amber',
    typicalDurationHe: '1–3 שנים להשלמת רישוי תתי-מתחמים + בנייה',
    certaintyPct: 87,
    marketPriceCitedPct: 74,
    transitionConditionHe: 'השלמת תנאי היתר הבנייה לחלקה הספציפית והנפקת היתר חפירה/דיפון',
    stallStateHe: 'קנייה בתת-מתחם שכבר נבנה (Mixed-Era) או אי קבלת משכנתא סמוך להריסה',
    riskMeters: { statutory: 18, overpaying: 84, delay: 38 },
    whatHappensHe:
      'מתחמים גדולים מתחלקים לשלבים: לחלק מהחלקות כבר הונפקו היתרי בנייה (0 < היתרים < יח"ד מוצע) בעוד בניינים שכנים באותו פוליגון מחכים ליזם או למימוש בשלב ב׳/ג׳.',
    risksHe: [
      'סיכון טעות קלאסית: לחשוב שהמתחם מאושר להריסה כשבפועל הבניין שלך תקוע בתת-מתחם האחרון או כבר נבנה וחודש.',
      'בנק למשכנתאות עלול לסרב או לדרוש שמאות שמרנית מאוד לבניין עם צו הריסה קרוב או דיירים שפונו.',
      'מחיר המודעה כבר מגלם קרוב לשווי דירה על הנייר — כדאי להשוות לדירת קבלן 10/90 בטאב 1.'
    ],
    verifyDocsHe: [
      'מיפוי גוש וחלקה מדויק של הבניין מתוך הפוליגון ובדיקה האם ההיתרים שייכים דווקא לחלקה זו.',
      'בדיקת עסקאות באותה חלקה כדי לשלול בניין שכבר עבר התחדשות (Mixed-Era).',
      'שמאות מוקדמת / אישור משכנתא עקרוני מותנה לסטטוס היתר.'
    ],
    appMappingHe: [
      'טאב 4 (שלב 2: ביצוע שלבי — בדוק תת-מתחם) מאפשר לחשוף בלחיצה את כל הגושים/חלקות בתוך הפוליגון.',
      'קפיצה מהחלקה לטאב 2 מראה מיד עסקאות חלקה וגיל בניין מינימלי ומקסימלי.',
      'בדיקת Mixed-Era מזהה חלקות שבהן עסקאות עד 1980 וגם מ-2015+ ומסמנת Disqualified אוטומטית.'
    ],
    jumpTarget: {
      workspace: 'complexes',
      stage: 'phased_execution',
      labelHe: 'בדוק מתחמים בביצוע שלבי (טאב 4)'
    }
  },
  {
    step: 6,
    key: 'evacuation_construction',
    titleHe: 'פינוי, ערבויות חוק מכר, הריסה ובנייה',
    shortTitleHe: 'פינוי ובנייה באתר',
    badgeTone: 'cyan',
    typicalDurationHe: '3–4.5 שנות בנייה בפועל',
    certaintyPct: 95,
    marketPriceCitedPct: 90,
    transitionConditionHe: 'השלמת השלד והגמרים, חיבור תשתיות וקבלת טופס 4',
    stallStateHe: 'עיכוב ביצוע של 18–36 חודשים השוחק תשואה שנתית מול החזר משכנתא חודשי',
    riskMeters: { statutory: 10, overpaying: 88, delay: 50 },
    whatHappensHe:
      'היזם מקבל ליווי בנקאי סגור, מעמיד ערבות חוק מכר בגובה שווי הדירה החדשה (לרבות כתב התחייבות/ערבות אוטונומית לשכר דירה חלופי לכל חודשי הבנייה), הדיירים מפונים, הבניין הישן נהרס והמגדל נבנה.',
    risksHe: [
      'תזמון הוא הכל: כל דחייה של שנתיים בהשלמה מורידה חדות את ה-IRR השנתי (גם אם הרווח השקלי זהה).',
      'דייר שנכנס אחרי מסירת דירות קבלן סביב הבנייה מפסיד גמישות והרבה פעמים כבילות מס.',
      'ליווי לא סגור או היעדר ערבות שכירות מעודכנת צמודת מדד.'
    ],
    verifyDocsHe: [
      'שם הבנק המלווה ונוסח ערבות חוק מכר + ערבות לשכירות חודשית ריאלית.',
      'מדד רגישות ללוחות זמנים: מה קורה ל-IRR אם אקזיט זז משנה 5 לשנה 7 או 9.',
      'שמירה על רצף תזרים מול תשלומי המשכנתא לאורך תקופת ההקמה.'
    ],
    appMappingHe: [
      'מפת הרגישות בטאב 1 (Heatmap) מראה מיידית לכל שנת פ"ב מהי התשואה השנתית ביציאה בסיום הפרויקט.',
      'במעבר משנה 5 לשנה 8, הכלי מזיז אוטומטית את עמודת ה-Heatmap ומעדכן IRR ורווח נקי.',
      'בטאב 1 אפשר להשוות ישירות מול מסלול קבלן 10/90 באותו רחוב.'
    ],
    jumpTarget: {
      workspace: 'simulator',
      labelHe: 'בדוק רגישות שנים במפה (טאב 1)'
    }
  },
  {
    step: 7,
    key: 'form4_delivery_exit',
    titleHe: 'טופס 4, מסירת מפתח ואקזיט / החזקה',
    shortTitleHe: 'טופס 4 ואקזיט',
    badgeTone: 'slate',
    typicalDurationHe: 'סיום פרויקט — מעמד הדירה עובר לנכס חדש',
    certaintyPct: 100,
    marketPriceCitedPct: 100,
    transitionConditionHe: 'מכירה נטו (בניכוי תיווך/עו"ד/מס שבח) או החזקה להשכרה במדרגת שכירות חדשה',
    stallStateHe: 'כניסת משקיע מאוחרת למתחם שכבר אוכלס — אפס אפסייד ועליות חיכוך מלאות',
    riskMeters: { statutory: 0, overpaying: 98, delay: 5 },
    whatHappensHe:
      'מתקבל טופס 4, הדייר מקבל מפתח לדירה החדשה (לרוב +12 מ"ר, ממ"ד, מרפסת, מעלית וחניה) והבניין נרשם בעסקאות רשות המסים כשנת בנייה חדשה (2015+). כאן מתממש ה-pbUplift ונפתח החלטת מכירה או השכרה מחדש.',
    risksHe: [
      'בחיפושים רגילים ביד2 מופיעות מודעות במתחמים שכבר הסתיימו והושכרו עם כיתוב מבלבל "עבר פינוי-בינוי".',
      'חישוב נטו ללא 2% עלויות מכירה, ₪18,000 קנס פירעון משכנתא ו-25% מס שבח למשקיע מטעה כלפי מעלה.',
      'מלכודת מיסוי במכירה מוקדמת (סעיף 49כ מול 49ב(2)): דייר ותיק תחת פטור פרק חמישי 4 שומר על ותק הדירה הישנה; חובת 18 חודשי החזקה מטופס 4 לפטור דירה יחידה חלה על רוכש דירה מקבלן על הנייר — ורכישה מדייר באמצע הדרך אחרי חתימה דורשת תכנון מס מוקדם.'
    ],
    verifyDocsHe: [
      'אימות שמחיר השוואת האקזיט מבוסס על עסקאות חדשות סמוכות עדכניות ולא ממוצע שכונתי כללי.',
      'מצב פטור מס שבח (דירה יחידה 0% מול משקיע 25%) ומדרגת מס רכישה בקנייה.',
      'חישוב הון נטו ריאלי בכיס לאחר פירעון יתרת המשכנתא.'
    ],
    appMappingHe: [
      'טאב 4 (שלב 4: אחרי רישוי / הושלם) מוסתר כברירת מחדל כדי למקד אותך רק לפני היתר ובתהליך.',
      'טאב 3 פוסל אוטומטית דירות בבניין חדש 2015+ או חלקה שכבר התחדשה (Disqualified).',
      'טאב 1 וטאב 3 מחשבים באקזיט את הערך הנקי אחרי 2% עלויות מכירה, עמלת יציאה ומס שבח.'
    ],
    jumpTarget: {
      workspace: 'market',
      marketMode: 'live',
      labelHe: 'בדוק מחיר דירה חדשה בשכונה (טאב 2)'
    }
  }
];

export const DUE_DILIGENCE_GATES = [
  {
    gateId: 'ownership',
    titleHe: 'שער 1 — זכויות קניין, טאבו ותפוסה',
    subtitleHe: 'בדיקות חובה לפני משא ומתן על המחיר — מונעות עסקאות מלכודת.',
    items: [
      {
        id: 'dd_tabu_extract',
        titleHe: 'נסח טאבו מרוכז ועדכני לחלקה',
        detailHe: 'אמת זהות בעלים, הצמדות (חניה/מחסן/גג) והיעדר עיקולים או הערות אזהרה חוסמות.',
        whereInAppHe: 'אמת גוש/חלקה בטאב 2 ו-טאב 3'
      },
      {
        id: 'dd_protected_tenant',
        titleHe: 'שלילת דייר מוגן / דמי מפתח / זכות מגורים לכל החיים',
        detailHe: 'מודעות זולות באופן מחשיד (<55% משווי שוק) מסתירות לרוב זכות מגורים או תפוסה.',
        whereInAppHe: 'אזהרת מחיר חריג + דגלי agy בטאב 3'
      },
      {
        id: 'dd_musaa_partial',
        titleHe: 'בעלות שלמה (תת-חלקה נפרדת) ולא חלק במושע',
        detailHe: 'שלילת פיצולים לא חוקיים או מכירת שברי חלקה שמתחפשים לדירה זולה.',
        whereInAppHe: 'ניקוי portion < 0.95 + Tier 2 בטאב 3'
      },
      {
        id: 'dd_signature_exclusivity',
        titleHe: 'היעדר "מאכער חתימות" עם בלעדיות מתחרה',
        detailHe: 'בדוק בפוליגון אם יש יזם אחד מוכר או מאבקי נציגויות משפטיים.',
        whereInAppHe: 'השוואת יזם נטען מול מתחם טאב 4'
      },
      {
        id: 'dd_elderly_tenants',
        titleHe: 'בדיקת הרכב דיירים והגנות קשישים (גילאי 70+ / 75+)',
        detailHe: 'וודא שבהסכם היזם הוסדרו תמורות קשיש כחוק (דיור מוגן / דירה חלופית / 2 קטנות), אחרת סירובם סביר ועוצר תביעות דייר סרבן.',
        whereInAppHe: 'שלבים 1 ו-4 + סינון מנהלת התחדשות'
      }
    ]
  },
  {
    gateId: 'statutory_gis',
    titleHe: 'שער 2 — אימות סטטוטורי, GIS ותת-מתחם',
    subtitleHe: 'אימות אובייקטיבי שהבניין באמת חלק מהמתחם וטרם מומש.',
    items: [
      {
        id: 'dd_building_age',
        titleHe: 'שנת בנייה אמיתית <= 1980 (ולא חלקת Mixed-Era)',
        detailHe: 'מוודא שהבניין לפני ת"י 413 ושלא נהרס כבר במסגרת בנייה חדשה באותה חלקה.',
        whereInAppHe: 'בודק חלקה טאב 2 + סינון טאב 3'
      },
      {
        id: 'dd_polygon_stage',
        titleHe: 'שיוך מדויק לשלב המתחם ("מאושר לפני היתר" מול "ביצוע שלבי")',
        detailHe: 'במתחמי ביצוע שלבי חובה לבדוק ספציפית באיזה תת-מתחם יושבת החלקה.',
        whereInAppHe: 'חשיפת גושים/חלקות בטאב 4'
      },
      {
        id: 'dd_mavat_provisions',
        titleHe: 'קריאת הוראות תכנית במבא"ת ובדיקת תוספת מ"ר רשמית',
        detailHe: 'בדיקה אם התב"ע מקנה +12 מ"ר, +25 מ"ר או תוספת מוגבלת (+0 מ"ר).',
        whereInAppHe: 'קישור מבא"ת טאב 4 + בורר +0/+12/+25 טאב 3'
      }
    ]
  },
  {
    gateId: 'spatial_valuation',
    titleHe: 'שער 3 — שמאות מרחבית, שטח אמיתי וגילום פ"ב',
    subtitleHe: 'מוודא שלא שילמת למוכר את הרווח העתידי של היזם כבר ביום הקנייה.',
    items: [
      {
        id: 'dd_area_verify',
        titleHe: 'השוואת מ"ר במודעה מול חציון רשות המסים בחלקה',
        detailHe: 'מוכרים מרחיבים ביד2 מרפסות/שטח ברוטו; חובה לחשב לפי נטו ריאלי.',
        whereInAppHe: 'הגנת שטח מנופח (פער >=25%) בטאב 3'
      },
      {
        id: 'dd_hope_share',
        titleHe: 'גילום פ"ב (Implied Hope Share) נמוך מ-55%',
        detailHe: 'בדיקה שהמחיר המבוקש קרוב לרצפת הישן הטהורה (pureOldFloorValue) ולא לשווי חדש.',
        whereInAppHe: 'מד גילום וחלון "הסבר חישוב" טאב 3'
      },
      {
        id: 'dd_fallback_no_pb',
        titleHe: 'מבחן שרידות: מה התשואה אם הפינוי-בינוי מתבטל (No-PB IRR)',
        detailHe: 'בדיקת הפסד הון פוטנציאלי מול התכנסות לערך הישן הטהור ברדיוס 300 מ׳.',
        whereInAppHe: 'עמודת No-PB IRR ו-Heatmap בטאב 1/3'
      }
    ]
  },
  {
    gateId: 'finance_tax',
    titleHe: 'שער 4 — מימון, מיסוי ובטוחות ביצוע',
    subtitleHe: 'בדיקה שהעסקה עומדת גם בתזרים, במימון הבנקאי וביציאה נטו.',
    items: [
      {
        id: 'dd_mortgage_approval',
        titleHe: 'אישור משכנתא לבניין ותיק/מיועד להריסה',
        detailHe: 'וודא גובה מימון מותר (עד 75% לדירה יחידה) ותמהיל ריביות תואם ל-Heatmap.',
        whereInAppHe: 'ציר שיעור ריבית (Heatmap) טאב 1'
      },
      {
        id: 'dd_taxes_exit',
        titleHe: 'חישוב מס רכישה, עלויות קנייה ומס שבח במכירה',
        detailHe: 'הבדל דרמטי בין דירה יחידה (פטור מס רכישה חלקי + 0% שבח) למשקיע (8% + 25%).',
        whereInAppHe: 'מגירת מיסוי ומתקדם בטאב 1'
      },
      {
        id: 'dd_bank_guarantees',
        titleHe: 'ערבות חוק מכר + ערבות שכירות בתוקף בביצוע',
        detailHe: 'לוודא לפני חתימת הסכם פינוי שהליווי הבנקאי מכסה דירה חדשה + שכר דירה.',
        whereInAppHe: 'שלב 6 בציר הפינוי-בינוי'
      }
    ]
  }
];

export const WORKED_VALUATION_EXAMPLE = {
  titleHe: 'דוגמה מוחשית: איך המודל המרחבי מפריד בין מציאה מדורגת A למלכודת גילום יתר',
  subjectHe: 'דירת 3 חדרים ישנה (1966), 68 מ"ר נטו מאומתים ברשות המסים · פוליגון GIS מאושר לפני היתר (אופק 6 שנים)',
  naiveOldPpsqm: 34500,
  pureOldLocPpsqm: 30200,
  taintExcludedPct: 12.5,
  microLocPct: 4.0,
  pureOldFloorValue: 2053600,
  newLocPpsqm: 41500,
  extraSqm: 12,
  expectedNewValue: 3320000,
  totalUpsideSpan: 1266400,
  scenarios: [
    {
      labelHe: 'עסקה א׳ — כניסה ממושמעת ("אלפא אמיתית")',
      askingPrice: 2380000,
      hopeSharePct: 25.8,
      upliftPct: 39.5,
      grade: 'A',
      verdictHe: 'עוברת! הקונה משלם רק 25.8% מפער ההשבחה, והעלייה הנגזרת (+39.5% ב-6 ש׳) מכה את הבורסה עם מרווח >= +2.0%.'
    },
    {
      labelHe: 'עסקה ב׳ — המוכר תימחר את הפינוי-בינוי מראש',
      askingPrice: 2860000,
      hopeSharePct: 63.7,
      upliftPct: 16.1,
      grade: 'B (נחסם מ-A)',
      verdictHe: 'אזהרה: 63.7% מפער ההשבחה כבר גולמו במחיר המבוקש (>55%). הסיכון של היזם עליך — המדרג עוצר בציון B.'
    }
  ]
};

export const RANKER_TIERS = [
  {
    tier: 0,
    labelHe: 'Tier 0 — עסקאות מאומתות ונקיות',
    colorClass: 'emerald',
    ruleHe: 'כתובת אומתה ברשות המסים לגוש/חלקה, מחיר ריאלי, ללא כפילות מתווך וללא דגלים אדומים חמורים.'
  },
  {
    tier: 1,
    labelHe: 'Tier 1 — ממתין לאימות כתובת / Pass 2',
    colorClass: 'indigo',
    ruleHe: 'דירה שלא פוסלה, אך טרם הוצלב מספר בית מדויק ברשות המסים (דורש השלמת Pass 2 או אימות).'
  },
  {
    tier: 2,
    labelHe: 'Tier 2 — אזהרת מחיר חריג / כפילות / דגל סיכון',
    colorClass: 'amber',
    ruleHe: 'מחיר <55% מערך השוק הסביבתי, כפילות מתווך משוערת, או דגל חמור בתיאור (דייר מוגן / בעלות חלקית).'
  },
  {
    tier: 3,
    labelHe: 'Tier 3 — נפסל (Disqualified)',
    colorClass: 'rose',
    ruleHe: 'בניין חדש מ-2015+, חלקה שכבר התחדשה (Mixed-Era), או מודעה ללא מחיר/שטח תקינים.'
  }
];

export const RANKER_GRADES = [
  {
    grade: 'A',
    tone: 'emerald',
    titleHe: 'מובילה מובהקת',
    ruleHe: 'מרווח IRR מול שוק ההון >= +2.0%, מגובה GIS/קומבינציה, גילום פ"ב <= 55% (במודל מרחבי), וללא דגל סיכון חמור.'
  },
  {
    grade: 'B',
    tone: 'indigo',
    titleHe: 'מכה שוק / חסימת גילום',
    ruleHe: 'IRR מנצח או משתווה לשוק ההון (Spread >= 0%), או עסקה חזקה שהורדה מ-A כי גילום הפ"ב חצה 55%.'
  },
  {
    grade: 'C',
    tone: 'amber',
    titleHe: 'גבולי / דגל אזהרה',
    ruleHe: 'מרווח בין -2.5% ל-0%, או דירה שספגה הורדה מ-A/B בגלל מחיר חשוד (<55%) או דגל סיכון חמור.'
  },
  {
    grade: 'D',
    tone: 'rose',
    titleHe: 'לא כדאי כלכלית',
    ruleHe: 'מרווח IRR שלילי יותר מ-2.5% מול שוק ההון תחת הנחות שמרניות של 0% עליית ערך שוק.'
  }
];

export const TEKEN_21_ZONES = [
  {
    rangeHe: 'מתחת ל-×2.3',
    labelHe: 'חסם כלכלי חריף',
    tone: 'rose',
    noteHe: 'מלבד מיקומי שיא בתל אביב, היזם מתקשה לעבור את סף הרווח המזערי בתקן 21 (מהדורת 2022: ~14%–16% במרכז, גבוה יותר בפריפריה) והתב"ע נתקעת.'
  },
  {
    rangeHe: '×2.4 עד ×2.9',
    labelHe: 'אזור גבולי — תלוי קרקע משלימה/עלויות',
    tone: 'amber',
    noteHe: 'רגיש מאוד לעליית תשומות בנייה, דרישות חניה תת-קרקעית וחיתוך תמורות דיירים (מעבר מ-+12 מ"ר ל-+0 מ"ר בערים צפופות).'
  },
  {
    rangeHe: '×3.0 ומעלה',
    labelHe: 'ישימות כלכלית גבוהה במרכז',
    tone: 'emerald',
    noteHe: 'מבסס היתכנות טובה בתקן 21 ותמורת בסיס של +12 מ"ר + ממ"ד ומרפסת (במיוחד כש-SachHeterim = 0 ויש צפי קידום).'
  }
];

export const PB_VS_SINGLE_BUILDING_COMPARISON = {
  titleHe: 'שאלת מפתח למשקיע: האם בניין בודד (תמ"א 38/2 / חלופת שקד) מסוכן יותר להתממשות ממתחם פינוי-בינוי?',
  verdictHe:
    'לפני אישור תב"ע — בניין בודד עשוי להיות מהיר יותר אם יש כבר תכנית עירונית מאושרת; אך מרגע שמתחם פינוי-בינוי (24+ יח"ד) חצה לשלב 4 (תב"ע מאושרת ב-GIS לפני היתר), ודאות ההתממשות והחוסן הכלכלי שלו גבוהים יותר משל בניין בודד לפני היתר.',
  axes: [
    {
      axisHe: 'מהירות תכנונית התחלתית (לפני תב"ע)',
      singleBuildingHe: 'יתרון זמני אפשרי: 12–24 בעלי דירות בלבד ואין צורך בתב"ע מתחמית חדשה — בתנאי שקיימת תכנית מדיניות בניינית/חלופת שקד בתוקף.',
      complexHe: 'איטי בהתחלה: איסוף חתימות בין מספר בניינים ואישור תב"ע בוועדה מחוזית/וותמ"ל אורכים לרוב 5–9 שנים.',
      higherRisk: 'מתחם (בשלבי 1–3)'
    },
    {
      axisHe: 'חוסן כלכלי, חניון וסף תקן 21',
      singleBuildingHe: 'סיכון קריסה גבוה יותר: מגרש צר (500–700 מ"ר) דורש חניון עמוק או מתקני חניה יקרים פר דירה, ללא קרקע משלימה, בשולי רווח דקים.',
      complexHe: 'גמישות תכנונית וכלכלית: מכפילי ×3+ על תא שטח גדול, חניון משותף יעיל, מגדלים ועירוב שימושים המייצרים עמידות לתקן 21.',
      higherRisk: 'בניין בודד'
    },
    {
      axisHe: 'מדיניות עיריות, תשתיות וגב קבלני',
      singleBuildingHe: 'סיכון רגולטורי וקבלני מוגבר: עם פקיעת תמ"א 38 עיריות מקשיחות היתרים לבניין בודד (ללא הפרשות לבתי ספר וגינות), ורבים מהיזמים הם קבלנים קטנים יותר.',
      complexHe: 'מועדף בעיריות: המתחם כולל שטחי ציבור (חום) ותשתיות, ומנוהל לרוב על ידי חברות יזמיות גדולות עם גב בנקאי חזק.',
      higherRisk: 'בניין בודד'
    },
    {
      axisHe: 'שורה תחתונה במערכת (שלב 4 ב-GIS)',
      singleBuildingHe: 'לא מופיע בשכבת מתחמי ה-GIS הממשלתית (מתחת ל-24 יח"ד); מוצג בטאב 3 עם אופק שמרני של 12 ש׳ ודורש אימות ידני בתיק הבניין העירוני.',
      complexHe: 'כשהמתחם ב-GIS בסטטוס "מאושר לפני היתר" (שלב 4), הזכויות והכלכלה כבר מעוגנות בתב"ע — העסקה יציבה יותר מבניין בודד שלפני היתר.',
      higherRisk: 'בניין בודד (מול מתחם שלב 4)'
    }
  ]
};

export const GUIDE_GLOSSARY = [
  {
    termHe: 'תקן 21 (מהדורת 2022 · שמאות להתחדשות עירונית)',
    categoryHe: 'שמאות ורגולציה',
    descHe: 'התקן השמאי שקובע אם תכנית פינוי-בינוי כלכלית לביצוע: בוחן עלויות בנייה, תמורות דיירים (בסיס מקובל +12 מ"ר ועד +0 מ"ר באזורי שיא צפופים) ושיעור רווח יזמי מזערי סביב ~14%–16% באזורי ביקוש במרכז (גבוה יותר בפריפריה).'
  },
  {
    termHe: 'מכפיל יח"ד (Unit Multiplier)',
    categoryHe: 'טאב 4 ותכנון',
    descHe: 'היחס בין מספר הדירות החדשות המוצעות לדירות הקיימות במתחם. ככל שהמכפיל גבוה יותר (לרוב ×3+ במרכז), כך היזם מממן בקלות את התמורות.'
  },
  {
    termHe: 'מתן תוקף לתב"ע ("חלון הזהב")',
    categoryHe: 'שלב סטטוטורי',
    descHe: 'השלב שבו התכנית מאושרת חוקית ופורסמה ברשומות (יש זכויות בנייה מחייבות), אך טרם הוצאו היתרי בנייה — מאזן מיטבי בין ודאות למחיר.'
  },
  {
    termHe: 'רוב מיוחס (66%) ודייר סרבן',
    categoryHe: 'משפטי והתארגנות',
    descHe: 'נדרשים 66% מבעלי הדירות במתחם (+ רוב כנדרש בכל בניין), אך הגשת תביעת דייר סרבן אפשרית משפטית רק לאחר מתן תוקף לתב"ע (שלב 4), ובכפוף להגנות דיירים קשישים (70+/75+).'
  },
  {
    termHe: 'דיירים קשישים (70+ / 75+) וסירוב סביר',
    categoryHe: 'חוק והגנות דיירים',
    descHe: 'בעלי דירות בני 70+ במועד החתימה הראשונה זכאים לחלופות תמורה מחוץ לדירה הסטנדרטית (2 דירות קטנות, דיור מוגן או מימון דירה חלופית; בגיל 75+ חובה להציע חלופה מחוץ לפרויקט). בהיעדרן — הסירוב נחשב סביר ובולם תביעה.'
  },
  {
    termHe: 'מיסוי מכירה באמצע פ"ב (49כ) מול טופס 4 (49ב(2))',
    categoryHe: 'מיסוי מקרקעין',
    descHe: 'סעיף 49כ דוחה את יום המכירה לדייר חתום; מכירה או קנייה באמצע ההליך מסכנת פטורים ודורשת ייעוץ מס. לאחר טופס 4 (סעיף 49ב(2)), דייר מקורי תחת פרק חמישי 4 שומר על ותק הדירה הישנה, בעוד קונה מקבלן על הנייר נדרש להחזיק 18 ח׳ מטופס 4.'
  },
  {
    termHe: 'מתחם פינוי-בינוי (24+ יח"ד) מול בניין בודד (תמ"א 38/2 / שקד)',
    categoryHe: 'GIS וסיכוני מימוש',
    descHe: 'בניין בודד אינו מופיע בשכבת ה-GIS הממשלתית ועשוי להתקדם מהר יותר רק כשקיימת תכנית עירונית, אך חשוף יותר לקריסת כלכליות חניון והקשיית היתרים; מתחם בשלב 4 (אחרי תב"ע) יציב יותר.'
  },
  {
    termHe: 'חלון זיהום פ"ב (T_taint)',
    categoryHe: 'טאב 3 · שווי מרחבי',
    descHe: 'חותך עסקאות "ישן" שסביבתן כבר זוהמה בציפיות פינוי-בינוי: 24 חודשים לפני הכרזה או עסקת קומבינציה, ו-36 חודשים לפני מתן תוקף לתב"ע (או 6 שנים לפוליגון ללא תאריך).'
  },
  {
    termHe: 'רצפת שווי ישן טהור (pureOldFloorValue)',
    categoryHe: 'טאב 3 · שווי מרחבי',
    descHe: 'שווי הדירה כישנה בלבד ללא חלומות פ"ב, מחושב מהשטח הנקי כפול מחיר המ"ר המרחבי המנוקה (לאחר סינון T_taint והתאמת מיקרו-מיקום).'
  },
  {
    termHe: 'גילום פ"ב (Implied Hope Share)',
    categoryHe: 'טאב 3 · שמאות',
    descHe: 'איפה יושב המחיר המבוקש בין רצפת הישן הטהורה (0%) לשווי החדש הצפוי (100%). מעל 55% — רוב הרווח היזמי כבר נכנס למחיר המוכר והדירה מוגבלת לציון B.'
  },
  {
    termHe: 'אלפא שקטה (Silent GIS Alpha)',
    categoryHe: 'טאב 3 · גילוי הזדמנויות',
    descHe: 'דירה ישנה שהצלבת הקואורדינטות במערכת ממקמת בתוך מתחם פ"ב מאושר או בהליך ב-GIS, למרות שמוכר המודעה ביד2 כלל לא הזכיר זאת בתיאור.'
  },
  {
    termHe: 'מקדם מיקרו-מיקום (λ_loc)',
    categoryHe: 'טאב 3 · שווי מרחבי',
    descHe: 'מכפיל היסטורי לפני חלון הזיהום (עד 16 שנה אחורה, כיווץ Empirical Bayes k=5, תחום ±20%) שמודד אם הבניין/הרחוב תמיד נסחרו בפרמיה או הנחה מול השכונה.'
  },
  {
    termHe: 'גודל מדגם אפקטיבי של קיש (N_eff)',
    categoryHe: 'טאב 3 · סטטיסטיקה',
    descHe: 'מדד לאיכות וכמות עסקאות ההשוואה המשוקללות בטבעת המרחבית. כש-N_eff < 8 ברדיוס הנבחר (150/300/500 מ׳), הטבעת מתרחבת אוטומטית.'
  },
  {
    termHe: 'חלקה מעורבת תקופות (Mixed-Era)',
    categoryHe: 'טאב 2 וטאב 3 · ניקוי נתונים',
    descHe: 'חלקה שיש בה גם עסקאות ישנות (<=1980) וגם עסקאות חדשות (2015+) — מעידה שבפועל ההתחדשות כבר קרתה, ולכן הדירה נפסלת אוטומטית.'
  },
  {
    termHe: 'עסקת קומבינציה',
    categoryHe: 'רשות המסים ו-GIS',
    descHe: 'עסקה שבה הבעלים מוכר אחוז מזכויות הקרקע ליזם בתמורה לדירות גמורות. המערכת מוחקת אותה מממוצעי המחיר אך שומרת אותה כאות פ"ב (8 ש׳).'
  },
  {
    termHe: 'פיצול עסקה לפי Portion',
    categoryHe: 'טאב 2 · ניקוי נתונים',
    descHe: 'שורות ברשות המסים של אותו גוש/חלקה/תת-חלקה בתוך <= 7 ימים שסכום חלקיהן הוא 1.00±0.02 מאוחדות אוטומטית לעסקה שלמה; מכירות חלקיות בודדות (<0.95) מוסרות.'
  },
  {
    termHe: 'דייר מוגן / דמי מפתח / שותפות במושע',
    categoryHe: 'טאב 3 · דגלים אדומים',
    descHe: 'זכויות מוגנות או בעלות חלקית שמקטינות דרמטית את שווי השוק. המנוע מסנן ניסוחים שלילים ("ללא דייר מוגן") ומוריד מקרים חיוביים ל-Tier 2 / ציון C.'
  },
  {
    termHe: 'ערבויות חוק מכר וערבות שכירות',
    categoryHe: 'שלב 6 · ביצוע',
    descHe: 'בטוחות בנקאיות שהדייר חייב לקבל לפני פינוי הדירה הישנה: ערבות בנקאית בשווי הדירה החדשה וערבות אוטונומית לתשלום דמי שכירות לאורך הבנייה.'
  },
  {
    termHe: 'IRR משוקלל-כסף ומודל DCA',
    categoryHe: 'טאב 1 וטאב 3 · השוואה הוגנת',
    descHe: 'מודד תשואה שנתית על כל שקל שיוצא מהכיס: בכל חודש בו משכנתא גדולה מהשכירות, ההפרש מושקע תיאורטית גם בשוק ההון להשוואה מדויקת באותו מועד.'
  }
];

/**
 * Filters glossary entries matching a free-text query across Hebrew titles, categories, and body.
 * @param {string} query
 * @param {typeof GUIDE_GLOSSARY} [items]
 */
export function filterGlossaryItems(query, items = GUIDE_GLOSSARY) {
  const q = String(query ?? '').trim().toLowerCase();
  const list = Array.isArray(items) ? items : [];
  if (!q) return list.slice();
  return list.filter((it) => {
    const hay = `${it.termHe || ''} ${it.categoryHe || ''} ${it.descHe || ''}`.toLowerCase();
    return hay.includes(q);
  });
}

/**
 * Produces a live, synchronized numerical snapshot from the user's current AppStore + Ranker state
 * for display inside Workspace 5 (/guide).
 *
 * @param {object} [params]
 */
export function buildLiveGuideSnapshot(params = {}) {
  const p = /** @type {any} */ (params || {});
  const simState = (p.simState && typeof p.simState === 'object') ? p.simState : DEFAULT_STATE;
  const adv = simState.advanced || DEFAULT_STATE.advanced;
  const rankerState = (p.rankerState && typeof p.rankerState === 'object') ? p.rankerState : {};
  const calcTaxFn = typeof p.simEngine?.calcIsraeliPurchaseTax === 'function'
    ? p.simEngine.calcIsraeliPurchaseTax
    : calcIsraeliPurchaseTax;
  const runSimFn = typeof p.simEngine?.runSimulation === 'function'
    ? p.simEngine.runSimulation
    : runSimulation;
  const ceilFn = typeof p.yad2Parser?.computeSearchBreakEvenCeiling === 'function'
    ? p.yad2Parser.computeSearchBreakEvenCeiling
    : computeSearchBreakEvenCeiling;

  const simRes = runSimFn(simState);
  const mode = simState.mode === 'kablan' ? 'kablan' : 'yad2';
  const evalYear = mode === 'yad2' && !simState.noPb
    ? Math.max(2, Math.min(25, Number(simState.pbYear) || 5))
    : Math.max(2, Math.min(25, Number(simState.horizon) || 10));

  const yearRow = simRes.yearsData[evalYear - 1] || simRes.yearsData[simRes.yearsData.length - 1];
  const propertyPrice = Math.max(0, Number(simState.propertyPrice) || 2400000);
  const taxProfile = adv.taxProfile || 'single';
  const purchaseTaxIls = Math.round(calcTaxFn(propertyPrice, taxProfile));

  const monthlyRentNet = Math.round((Number(adv.monthlyRent) || 0) * (1 - (Number(adv.maintenance) || 0) / 100));
  const monthlyMortgagePmt = Math.round(simRes.monthlyMortgagePmt || 0);
  const monthlyCashflow = monthlyRentNet - monthlyMortgagePmt;

  const colCfg = rankerState.collectorConfig || {};
  const metaBench = Number(rankerState.searchMeta?.neighborhoodNewPpsqm) || 0;
  const benchmarkSource = metaBench > 0 ? 'live_neighborhood' : 'reference_default';
  const refNewPpsqm = metaBench > 0 ? metaBench : 42000;
  const ceilingCalc = ceilFn(refNewPpsqm, {
    refSqm: 68,
    extraInteriorSqm: 12,
    minUpliftPct: 25
  });
  const manualCeiling = Number(colCfg.thresholdPrice) > 0 ? Number(colCfg.thresholdPrice) : null;
  const effectiveCeilingIls = manualCeiling || ceilingCalc?.maxAskingPrice || 2690000;

  return {
    mode,
    noPb: Boolean(simState.noPb),
    propertyPrice,
    equityPct: Number(simState.equityPct) || 25,
    totalCapital: Math.round(simRes.totalCapital || 0),
    totalCashDeployed: Math.round(simRes.totalCashDeployed || 0),
    mortgagePrincipal: Math.round(simRes.mortgagePrincipal || 0),
    mortgageRate: Number(simState.mortgageRate) || 3.75,
    mortgageMethod: adv.mortgageMethod || 'spitzer',
    stockReturn: Number(simState.stockReturn) || 10.0,
    stockTax: Number(adv.stockTax ?? 25),
    reCapGainsTax: Number(adv.reCapGainsTax ?? 0),
    taxProfile,
    purchaseTaxIls,
    pbYear: Number(simState.pbYear) || 5,
    pbUplift: Number(adv.pbUplift ?? 30),
    keyYears: Number(simState.keyYears) || 2,
    paymentPlanUpfrontPct: Math.round((Number(simState.paymentPlanUpfront) || 0.1) * 100),
    idleYield: Number(adv.idleYield ?? 2.75),
    evalYear,
    monthlyRentNet,
    monthlyMortgagePmt,
    monthlyCashflow,
    cashflowDca: adv.cashflowDca !== false,
    reNetWorth: Math.round(yearRow?.netWorthRealEstate || 0),
    stockNetWorth: Math.round(yearRow?.netWorthStock || 0),
    reIrrPct: Number((yearRow?.cagrTotalCapital ?? 0).toFixed(2)),
    stockIrrPct: Number((yearRow?.cagrStock ?? 0).toFixed(2)),
    irrSpreadPct: Number(((yearRow?.cagrTotalCapital ?? 0) - (yearRow?.cagrStock ?? 0)).toFixed(2)),
    valuationMode: rankerState.valuationMode === 'naive' ? 'naive' : 'spatial',
    compRadiusMeters: Number(rankerState.compRadiusMeters) || 300,
    effectiveCeilingIls,
    ceilingIsManual: Boolean(manualCeiling),
    benchmarkSource,
    refNewPpsqm,
    waitHorizons: { approved: 6, inProgress: 8, outsideOld: 12 },
    listingsCount: Array.isArray(rankerState.listings) ? rankerState.listings.length : 0
  };
}

const GuideContent = {
  GUIDE_SECTIONS,
  PB_LIFECYCLE_STAGES,
  DUE_DILIGENCE_GATES,
  WORKED_VALUATION_EXAMPLE,
  RANKER_TIERS,
  RANKER_GRADES,
  TEKEN_21_ZONES,
  PB_VS_SINGLE_BUILDING_COMPARISON,
  GUIDE_GLOSSARY,
  filterGlossaryItems,
  buildLiveGuideSnapshot
};

export default GuideContent;
