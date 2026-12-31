# Halla API Backend

Worker API مستقل لخدمة Halla. هذا المسار لا يغيّر مشروع Cloudflare Pages الحالي ولا ينشره تلقائيًا.

## ما الذي يفعله؟

- `GET /api/health`: يعرض حالة تهيئة المصادقة والمزودات ومحدد الاستخدام كقيم منطقية فقط؛ لا يعرض أسرارًا.
- `GET /api/me`: يتحقق من جلسة Supabase Auth ويؤكد أن المستخدم أدمن أو موظف نشط.
- `POST /api/ai/chat`: يستدعي Gemini أو OpenAI بعد التحقق من العضوية وتطبيق حد الاستخدام.
- لا توجد عمليات كتابة إلى قاعدة بيانات Halla في هذه النسخة.
- لا يوجد استخدام لـ`service_role` أو Supabase Secret Key.
- `AI_ENABLED=false` افتراضيًا. لا تغيّره قبل اختبار Preview حي.

## نماذج الذكاء الاصطناعي

- Gemini: `gemini-3.8-flash` عبر Gemini Developer API.
- OpenAI اختياري: `gpt-6.2-sol` عبر Responses API.

راجِع وثائق الموديلات قبل تغييرها؛ الإصدارات والمعرّفات قد تتغير. استخدام OpenAI API يحتاج مفتاحًا وفوترة API مستقلين عن اشتراك ChatGPT.

## الإعداد

الملف `wrangler.jsonc` داخل هذا المجلد يستخدم:
- `SUPABASE_URL` لمشروع `halla-concierge`.
- `SUPABASE_PUBLISHABLE_KEY` placeholder؛ استبدله بمفتاح Publishable في إعدادات Worker.
- `AI_ENABLED=false` كقفل آمن.
- `AI_RATE_LIMITER` بمعدل 20 طلبًا لكل 60 ثانية لكل مفتاح مستخدم ولكل موقع Cloudflare. حدود Cloudflare تقريبية وليست حدًا عالميًا صارمًا.
- `namespace_id` قيمة موجبة فريدة على مستوى حساب Cloudflare؛ إذا كانت مستخدمة سابقًا فاختر قيمة أخرى قبل النشر.

### الأسرار

من Cloudflare Worker Settings → Variables and Secrets → Add → Secret:
- أضف `GEMINI_API_KEY` وانسخ القيمة مباشرة من Google AI Studio.
- لا تحفظ المفتاح في GitHub أو الواجهة أو ملفات إعداد Wrangler.
- لا تضع المفتاح في المحادثة.
- `OPENAI_API_KEY` اختياري فقط عند إعداد حساب OpenAI Platform.

لا تفعّل `AI_ENABLED=true` إلا بعد إضافة السر، ومراجعة الإعدادات، وإتمام دمج Supabase Auth في الواجهة، ونجاح Preview.

## الاختبارات المحلية

يتطلب Node.js 20 أو أحدث:

```bash
npm test
```

الاختبارات تستعمل mock للخدمات الخارجية. نجاحها لا يعني أن Gemini API أو مصادقة Supabase الحية قد تم اختبارهُما.

## مهم قبل دمج الواجهة

ملف `halla-app(7).zip` المؤقت يعتمد على PIN محلي في المتصفح ولا يرسل Supabase access token. لذلك لا يستطيع استدعاء `/api/me` أو `/api/ai/chat` قبل دمج Supabase Auth في ZIP أحدث. لا تفتح AI عبر الواجهة قبل هذا الدمج.

## خطة النشر

1. أنشئ Worker منفصلًا باسم `halla-api` من هذا المجلد/الفرع.
2. أدخل Supabase Publishable key في متغيرات Worker.
3. أضف سر Gemini يدويًا في Cloudflare Secrets.
4. تحقق من `GET /api/health`، مع بقاء AI مغلقًا.
5. ادمج تسجيل الدخول في أحدث ZIP، ثم اختبر `GET /api/me` بحساب أدمن وموظف وحساب غير عضو.
6. نفّذ استدعاء Gemini واحدًا في Preview مع حدود الاستخدام.
7. لا تغيّر Pages Production أو تفعّل AI قبل اجتياز Preview ومراجعة المالك.

## مصدر الحقيقة الحالي

- Pages project: `halla-app`، Direct Upload.
- Supabase project: `halla-concierge`، المرجع `mvwuvxmneusphifrdrnc`.
- الجداول: `hotels`, `prices`, `hotel_adjust`, `commission_rules`, `bus_fares`, `sources`, `admins`, `staff`.
- هذا Worker لا يغيّر هذه الجداول.


## حالة النشر في Cloudflare

- Worker المستقل: `halla-api`.
- مستودع GitHub: `mmoamenahmed057-png/halla-app`.
- فرع الإنتاج في Workers Builds: `feature/halla-api-backend`.
- Root directory: `backend/halla-api`.
- Build command: `npm test`.
- Deploy command: `npx wrangler deploy`.
- `AI_ENABLED=false` حتى اكتمال إعداد الأسرار ودمج المصادقة في الواجهة.
- `AI_RATE_LIMITER` يستخدم namespace ID نصيًا موجبًا `7429802631` مع حد 20 طلبًا لكل 60 ثانية لكل Cloudflare location. يجب أن يظل هذا المعرّف فريدًا داخل الحساب.

تغيير فرع الإنتاج تم بعد إنشاء Worker؛ لذلك يحتاج الفرع إلى commit جديد حتى يبدأ أول Build من الكود الموجود فيه. لا تعتمد على أي Deployment من Dashboard Template كنسخة Backend.
