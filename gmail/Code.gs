/**
 * morning-agent: Gmail watcher (Google Apps Script, free, runs inside your Google account)
 *
 * Every 15 minutes: looks at new inbox emails, skips payments/ads/newsletters,
 * and sends a short Telegram message for emails from real people or about jobs
 * (recruiters, interviews, applications, LinkedIn job alerts for internships).
 * Every evening at ~20:00: sends a digest of the day's important emails.
 *
 * /gmail in Telegram: the Cloudflare Worker calls this script's Web App URL (doGet),
 * which checks new emails right away and sends the list of important ones since the last digest.
 *
 * Setup: see gmail/README.md. Script Properties needed:
 *   GROQ_API_KEY, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, WEBAPP_KEY
 */

const SEEN_LABEL = "morning-agent/seen"; // added to every email we looked at, so it is checked only once
const MODEL = "openai/gpt-oss-120b";
const MAX_EMAILS_PER_RUN = 15;
const BODY_CHARS = 1500; // only the start of an email is sent to Groq

// What counts as a good internship for me (used for LinkedIn job alerts)
const MY_PROFILE = `Computer Systems student at Riga Technical University (2nd of 3 years). Non-EU student living in Riga.
Skills: Python, SQL, some C, Java, Rust; builds AI agents with LLM APIs, learning data/lakehouse engineering.
WANTED: INTERNSHIPS only (also "working student" / "trainee"). Skip junior, mid and senior full-time jobs.
Fields (keep these):
- LLM / AI engineering (AI agents, LLM apps, applied ML, AI automation)
- Data engineering (pipelines, ETL, lakehouse, Spark, analytics engineering)
- Platform / cloud / DevOps engineering (infrastructure, Kubernetes, CI/CD, SRE)
- ALSO general IT / software internships with a broad English title, e.g. "IT Internship", "Software Engineering Intern",
  "Tech Internship", "Technology Internship" (often one post with several tracks inside). Keep these too.
NOT wanted: QA/testing only, sales, marketing, support, HR/recruiting, finance/regulatory reporting, design, non-tech roles.
OPEN TO FOREIGNERS: he is not an EU citizen and does not speak Latvian or German.
Keep a role only if English is the working language and nothing says it needs EU citizenship,
an existing EU work permit or a local language. A mention of international candidates or visa sponsorship is a plus.
Treat a job title written in Latvian or German (e.g. "prakse", "praktikants", "specialists", "Praktikum",
"Werkstudent", "Entwickler", "(m/w/d)") as requiring the local language, unless the email says English is enough.
Locations: Riga/Latvia is the TOP priority, then Berlin/Germany, also Estonia, Lithuania, Izmir (Türkiye) or remote.`;
const JOB_BODY_CHARS = 6000; // job alert emails list several roles, so read more of them
const JOBS_KEEP_DAYS = 60; // kept internships are remembered this long (for "last month" questions)

// Obvious noise, skipped without asking the AI (saves Groq requests)
const SKIP_SENDERS = /(no-?reply|noreply|notifications?|newsletter|news|marketing|promo|billing|invoice|receipts?|orders?|payments?|support|info)@/i;
const SKIP_WORDS = /(invoice|receipt|payment|paid|order (confirmation|#)|your order|subscription|renewal|discount|% off|sale|newsletter|unsubscribe|rēķins|maksājums|fatura|ödeme|sipariş|indirim|kampanya)/i;
const JOB_SENDERS = /(jobalerts-noreply@linkedin\.com|jobs-noreply@linkedin\.com|messages-noreply@linkedin\.com|inmail-hit-reply@linkedin\.com|@greenhouse\.io|@lever\.co|@workday|@smartrecruiters|@teamtailor|@personio)/i;

// ---------- Runs every 15 minutes ----------
function checkNewEmails() {
  const label = GmailApp.getUserLabelByName(SEEN_LABEL) || GmailApp.createLabel(SEEN_LABEL);
  const threads = GmailApp.search(`in:inbox newer_than:2d -label:${SEEN_LABEL.replace("/", "-")} -category:promotions -category:social -category:forums`, 0, MAX_EMAILS_PER_RUN);

  for (const thread of threads) {
    const msg = thread.getMessages().pop(); // newest message in the conversation
    const from = msg.getFrom();
    const subject = msg.getSubject() || "(no subject)";
    const isJobSender = JOB_SENDERS.test(from);

    let result = null;
    if (isJobSender || !(SKIP_SENDERS.test(from) || SKIP_WORDS.test(subject))) {
      result = classify(from, subject, msg.getPlainBody().slice(0, isJobSender ? JOB_BODY_CHARS : BODY_CHARS), isJobSender);
    }

    if (result && result.category !== "skip") {
      const icon = result.category === "job" ? "💼" : "📧";
      const jobs = cleanJobs(result.jobs, msg.getDate());
      jobs.sort((a, b) => rank(a) - rank(b));
      const jobLines = jobs.map((j) => (rank(j) === 0 ? "📍" : "") + `• ${j.title} – ${j.company}, ${j.city}${j.url ? "\n  " + j.url : ""}`).join("\n");
      sendTelegram(`${icon} ${shortName(from)}\n${subject}\n\n${result.summary}${jobLines ? "\n\n" + jobLines : ""}`);
      rememberForDigest(`${icon} ${shortName(from)}: ${result.summary}`);
      rememberJobs(jobs);
    }
    thread.addLabel(label); // never check this email again (it stays unread for you)
  }
}

// ---------- Runs every evening ----------
function sendEveningDigest() {
  const props = PropertiesService.getScriptProperties();
  const items = JSON.parse(props.getProperty("DIGEST") || "[]");
  const text = items.length
    ? `🌙 Bugünün önemli e-postaları (${items.length})\n\n` + items.map((x) => "• " + x).join("\n")
    : "🌙 Bugün önemli bir e-posta yok.";
  sendTelegram(text);
  props.deleteProperty("DIGEST");
}

// ---------- /gmail: called by the Cloudflare Worker ----------
function doGet(e) {
  const key = PropertiesService.getScriptProperties().getProperty("WEBAPP_KEY");
  if (!key || !e || !e.parameter || e.parameter.key !== key) {
    return ContentService.createTextOutput("forbidden");
  }
  const items = JSON.parse(PropertiesService.getScriptProperties().getProperty("DIGEST") || "[]");
  if (e.parameter.mode === "jobs") {
    // For the chat agent: internships kept in the last N days (default 30)
    const days = Number(e.parameter.days) || 30;
    const since = Date.now() - days * 86400000;
    const jobs = loadJobs().filter((j) => j.date >= since).sort((a, b) => rank(a) - rank(b) || b.date - a.date);
    return ContentService.createTextOutput(JSON.stringify({ days, count: jobs.length, jobs: jobs.map(publicJob) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
  if (e.parameter.mode === "list") {
    // For the chat agent: just return today's important emails, send nothing
    return ContentService.createTextOutput(JSON.stringify({ emails: items })).setMimeType(ContentService.MimeType.JSON);
  }
  checkNewEmails(); // new important emails are sent one by one
  const fresh = JSON.parse(PropertiesService.getScriptProperties().getProperty("DIGEST") || "[]");
  sendTelegram(
    fresh.length
      ? `📬 Son özetten beri önemli e-postalar (${fresh.length})\n\n` + fresh.map((x) => "• " + x).join("\n")
      : "📬 Son özetten beri önemli bir e-posta yok."
  );
  return ContentService.createTextOutput("ok");
}

// ---------- AI: is this email worth a message? ----------
function classify(from, subject, body, isJobSender) {
  const prompt = `You filter Arslan's email. Decide the category of this email:
- "person": written by a real person to him (professor, classmate, friend, family, a recruiter writing personally)
- "job": about jobs or internships: interview invitations, application updates, recruiter messages, job alerts
- "skip": everything else (payments, receipts, ads, newsletters, automatic notifications, security codes)
${isJobSender ? `This is a job alert or ATS email. Keep ONLY internships that match his WANTED fields AND are open to foreigners as described in his profile. Ignore all other roles in the email; if none are left, use "skip". Application updates and interview invitations from companies are always "job".\nHis profile: ${MY_PROFILE}` : ""}
Reply ONLY with JSON: {"category": "person|job|skip", "summary": "1-2 short sentences in Turkish: who wants what, or what kind of internships were kept", "jobs": [{"title": "...", "company": "...", "city": "...", "url": "the job link from the email if there is one", "why": "max 10 words in Turkish: why it fits"}]}
"jobs" lists only the kept internships (empty for other emails).

From: ${from}
Subject: ${subject}
Body:
${body}`;

  let res;
  for (let attempt = 0; attempt < 3; attempt++) {
    res = UrlFetchApp.fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "post",
      contentType: "application/json",
      headers: { Authorization: "Bearer " + getSecret("GROQ_API_KEY") },
      payload: JSON.stringify({
        model: MODEL,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: prompt }],
      }),
      muteHttpExceptions: true,
    });
    if (res.getResponseCode() !== 429) break;
    // 429 = Groq free-tier limit (tokens per minute). Wait as long as Groq asks, then try again.
    const wait = Number(res.getHeaders()["retry-after"] || res.getHeaders()["Retry-After"] || 20);
    Utilities.sleep(Math.min(Math.max(wait, 5), 60) * 1000);
  }
  if (res.getResponseCode() !== 200) {
    console.error("Groq error " + res.getResponseCode());
    return null; // try nothing now; the email is still labelled, so no repeat spam
  }
  try {
    return JSON.parse(JSON.parse(res.getContentText()).choices[0].message.content);
  } catch (e) {
    return null;
  }
}

// ---------- Internship memory (for "show me internships from the last month") ----------
function cleanJobs(jobs, date) {
  if (!Array.isArray(jobs)) return [];
  return jobs
    .filter((j) => j && j.title)
    .map((j) => {
      const id = String(j.url || "").match(/jobs\/view\/(\d+)/); // shorten LinkedIn tracking links
      return {
        title: String(j.title).slice(0, 120),
        company: String(j.company || "").slice(0, 60),
        city: String(j.city || "").slice(0, 40),
        url: id ? `https://www.linkedin.com/jobs/view/${id[1]}` : String(j.url || "").slice(0, 200),
        why: String(j.why || "").slice(0, 80),
        date: date ? date.getTime() : Date.now(),
      };
    });
}

// Riga first, then Berlin, then the rest; newest first inside each group
function rank(j) {
  const c = (j.city || "").toLowerCase();
  return c.includes("riga") || c.includes("rīga") ? 0 : c.includes("berlin") ? 1 : 2;
}

function publicJob(j) {
  return { ...j, date: Utilities.formatDate(new Date(j.date), "Europe/Riga", "dd.MM.yyyy") };
}

// Script Properties hold max 9 KB per value, so the list is stored in several chunks
function loadJobs() {
  const props = PropertiesService.getScriptProperties();
  const n = Number(props.getProperty("JOBS_CHUNKS") || 0);
  let text = "";
  for (let i = 0; i < n; i++) text += props.getProperty("JOBS_" + i) || "";
  try {
    return text ? JSON.parse(text) : [];
  } catch (e) {
    return [];
  }
}

function saveJobs(jobs) {
  const props = PropertiesService.getScriptProperties();
  const text = JSON.stringify(jobs);
  const size = 8000;
  const chunks = Math.ceil(text.length / size);
  const values = { JOBS_CHUNKS: String(chunks) };
  for (let i = 0; i < chunks; i++) values["JOBS_" + i] = text.slice(i * size, (i + 1) * size);
  props.setProperties(values);
  const old = Number(props.getProperty("JOBS_CHUNKS_OLD") || 0);
  for (let i = chunks; i < old; i++) props.deleteProperty("JOBS_" + i);
  props.setProperty("JOBS_CHUNKS_OLD", String(chunks));
}

function rememberJobs(newJobs) {
  if (!newJobs.length) return;
  const since = Date.now() - JOBS_KEEP_DAYS * 86400000;
  const all = loadJobs().filter((j) => j.date >= since);
  const key = (j) => (j.title + "|" + j.company).toLowerCase();
  const seen = new Set(all.map(key));
  for (const j of newJobs) if (!seen.has(key(j))) { all.push(j); seen.add(key(j)); }
  saveJobs(all.slice(-200));
}

// ---------- Run ONCE by hand: fills the internship memory from the last 30 days of job alerts ----------
function backfillJobs() {
  // Can be run several times: it remembers which emails are done and continues from there.
  const props = PropertiesService.getScriptProperties();
  const done = new Set(JSON.parse(props.getProperty("BACKFILL_DONE") || "[]"));
  const started = Date.now();
  const threads = GmailApp.search("from:(jobalerts-noreply@linkedin.com OR jobs-noreply@linkedin.com) newer_than:30d", 0, 80);
  const todo = [];
  for (const thread of threads)
    for (const msg of thread.getMessages())
      if (!done.has(msg.getId()) && msg.getDate().getTime() >= Date.now() - 30 * 86400000) todo.push(msg);

  let emails = 0, kept = 0, failed = 0;
  for (const msg of todo) {
    if (Date.now() - started > 4.5 * 60 * 1000) break; // Apps Script stops at 6 minutes
    const result = classify(msg.getFrom(), msg.getSubject() || "", msg.getPlainBody().slice(0, JOB_BODY_CHARS), true);
    if (!result) { // Groq still says no: probably the daily limit, so stop and try again later
      if (++failed >= 2) break;
      continue;
    }
    emails++;
    done.add(msg.getId());
    if (result.category === "job") {
      const jobs = cleanJobs(result.jobs, msg.getDate());
      kept += jobs.length;
      rememberJobs(jobs);
    }
    Utilities.sleep(20000); // free tier: about 3 of these big requests per minute
  }
  props.setProperty("BACKFILL_DONE", JSON.stringify([...done].slice(-300)));
  const left = todo.length - emails;
  sendTelegram(left > 0
    ? `🗂 Tarama: ${emails} e-posta bitti, ${kept} staj kaydedildi. ${left} e-posta kaldı: backfillJobs'u tekrar çalıştır${failed ? " (Groq limiti doldu, biraz bekleyip)" : ""}.`
    : `🗂 Son 30 gün tamam: ${emails} e-posta tarandı, ${kept} staj kaydedildi. Bota "son 1 ayın stajlarını göster" diyebilirsin.`);
}

// Run by hand to test the filter without waiting for a real alert email (nothing is saved)
function testJobFilter() {
  const fake = `Your job alert for intern in Riga
IT Internship - Swisscom DevOps Center Riga - Riga (Hybrid). International team, English. Tracks: data platform automation with Python, Kubernetes, Elastic.
https://www.linkedin.com/comm/jobs/view/1111111111
Regulatory Reporting Internship - Luminor Group - Riga (Hybrid). Banking reports, Excel.
https://www.linkedin.com/comm/jobs/view/2222222222
Praktikants/-e personāla atlases projektos - Tet.lv - Riga
https://www.linkedin.com/comm/jobs/view/3333333333
Data Engineering Intern - Zalando - Berlin. English-speaking team, visa support.
https://www.linkedin.com/comm/jobs/view/4444444444
Werkstudent DevOps (m/w/d) - Siemens - Berlin. Sehr gute Deutschkenntnisse.
https://www.linkedin.com/comm/jobs/view/5555555555`;
  const r = classify("LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>", "intern in Riga", fake, true);
  if (!r) return sendTelegram("🧪 Test: Groq cevap vermedi (limit?). Bir dakika sonra tekrar dene.");
  const jobs = cleanJobs(r.jobs, new Date()).sort((a, b) => rank(a) - rank(b));
  sendTelegram("🧪 Filtre testi (5 sahte ilan, beklenen: Swisscom + Zalando)\n\n" +
    (jobs.map((j) => (rank(j) === 0 ? "📍" : "") + `• ${j.title} – ${j.company}, ${j.city}\n  ${j.why}`).join("\n") || "hiçbiri geçmedi"));
}

// Run by hand after changing MY_PROFILE: the next backfillJobs() reads the last 30 days again with the new rules
function resetBackfill() {
  PropertiesService.getScriptProperties().deleteProperty("BACKFILL_DONE");
}

// ---------- Helpers ----------
function sendTelegram(text) {
  UrlFetchApp.fetch(`https://api.telegram.org/bot${getSecret("TELEGRAM_BOT_TOKEN")}/sendMessage`, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify({ chat_id: getSecret("TELEGRAM_CHAT_ID"), text: text.slice(0, 4000) }),
    muteHttpExceptions: true,
  });
}

function rememberForDigest(line) {
  const props = PropertiesService.getScriptProperties();
  const items = JSON.parse(props.getProperty("DIGEST") || "[]");
  items.push(line.slice(0, 300));
  props.setProperty("DIGEST", JSON.stringify(items.slice(-40)));
}

function shortName(from) {
  return from.replace(/<.*>/, "").replace(/"/g, "").trim() || from;
}

function getSecret(name) {
  const value = PropertiesService.getScriptProperties().getProperty(name);
  if (!value) throw new Error(`Script Property ${name} is missing (Project Settings → Script Properties).`);
  return value;
}

// ---------- Run ONCE by hand to install the timers ----------
function setup() {
  ScriptApp.getProjectTriggers().forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger("checkNewEmails").timeBased().everyMinutes(15).create();
  ScriptApp.newTrigger("sendEveningDigest").timeBased().everyDays(1).atHour(20).inTimezone("Europe/Riga").create();
  sendTelegram("✅ Gmail izleyici kuruldu. Önemli e-postalar ve iş ilanları buraya gelecek, akşam 20:00'de günün özeti.");
}
