/**
 * availability.js
 * Answers "are you available on <date>?" from the booking app's LIVE calendar.
 *
 * Why this exists: the concierge's welcome message promises "Availability
 * inquiries", but nothing behind it could actually check a date — the FAQ
 * engine only knows static text, and sending the question to the AI would
 * cost credits and still produce a guess. This reads the real Bookings sheet
 * through a small public JSON feed (Code.gs -> doGet ?api=availability), so
 * answers are current, free, and correct.
 *
 * The feed carries NO guest data — only which accommodation is occupied on
 * which dates. Nothing here can leak a name, contact or amount.
 *
 * Exposes CampEnokiAvailability.answer(query) -> response | null.
 * Returning null means "not an availability question" — the caller then falls
 * through to the normal FAQ/AI routing, so this can never swallow a question
 * it has no business answering.
 */
(function (global) {
  const FEED_TTL_MS = 120000; // 2 min, matching the server-side cache
  const FETCH_TIMEOUT_MS = 8000;
  const SEARCH_AHEAD_DAYS = 45; // how far to look when suggesting alternatives

  let feedCache = { at: 0, data: null };

  // ---------------------------------------------------------------- feed

  async function getFeed() {
    if (feedCache.data && Date.now() - feedCache.at < FEED_TTL_MS) return feedCache.data;
    const settings = await global.CampEnokiData.getSettings();
    if (!settings.bookingApiUrl) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const url = settings.bookingApiUrl + (settings.bookingApiUrl.includes("?") ? "&" : "?") + "api=availability";
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error("availability feed returned " + res.status);
      const data = await res.json();
      if (!data || !Array.isArray(data.cottages) || !Array.isArray(data.booked)) {
        throw new Error("availability feed has an unexpected shape");
      }
      feedCache = { at: Date.now(), data };
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  // ------------------------------------------------------------ date utils

  const MONTHS = {
    jan: 0, january: 0, enero: 0,
    feb: 1, february: 1, pebrero: 1, febrero: 1,
    mar: 2, march: 2, marso: 2,
    apr: 3, april: 3, abril: 3,
    may: 4, mayo: 4,
    jun: 5, june: 5, hunyo: 5,
    jul: 6, july: 6, hulyo: 6,
    aug: 7, august: 7, agosto: 7,
    sep: 8, sept: 8, september: 8, setyembre: 8, septiembre: 8,
    oct: 9, october: 9, oktubre: 9,
    nov: 10, november: 10, nobyembre: 10,
    dec: 11, december: 11, disyembre: 11, diciembre: 11,
  };

  const MONTH_NAMES = ["January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"];

  // Sunday = 0, matching Date#getDay
  const WEEKDAYS = {
    sunday: 0, sun: 0, linggo: 0, lingo: 0,
    monday: 1, mon: 1, lunes: 1,
    tuesday: 2, tue: 2, tues: 2, martes: 2,
    wednesday: 3, wed: 3, miyerkules: 3, miercoles: 3,
    thursday: 4, thu: 4, thurs: 4, huwebes: 4,
    friday: 5, fri: 5, biyernes: 5, viernes: 5,
    saturday: 6, sat: 6, sabado: 6,
  };

  const MONTH_ALT = Object.keys(MONTHS).join("|");
  const WEEKDAY_ALT = Object.keys(WEEKDAYS).join("|");

  function startOfToday() {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    return d;
  }

  function addDays(date, n) {
    const d = new Date(date.getTime());
    d.setDate(d.getDate() + n);
    return d;
  }

  /** Local-time YYYY-MM-DD. Deliberately not toISOString(), which shifts to UTC
   *  and would report the wrong day for anyone east of Greenwich — i.e. every
   *  guest booking from the Philippines. */
  function ymd(date) {
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return date.getFullYear() + "-" + m + "-" + d;
  }

  function prettyDate(key) {
    const [y, m, d] = key.split("-").map(Number);
    return MONTH_NAMES[m - 1] + " " + d + ", " + y;
  }

  function daysBetween(aKey, bKey) {
    return Math.round((new Date(aKey + "T00:00:00") - new Date(bKey + "T00:00:00")) / 86400000);
  }

  /** A bare "Jan 15" means the NEXT Jan 15 — if it has already gone by this
   *  year, the guest means next year. */
  function resolveYear(monthIdx, day, explicitYear, today) {
    if (explicitYear) return explicitYear;
    let year = today.getFullYear();
    const candidate = new Date(year, monthIdx, day);
    candidate.setHours(0, 0, 0, 0);
    if (candidate < today) year += 1;
    return year;
  }

  function makeDate(monthIdx, day, year) {
    const d = new Date(year, monthIdx, day);
    d.setHours(0, 0, 0, 0);
    // Rejects things like "February 31", which Date would silently roll over.
    if (d.getMonth() !== monthIdx || d.getDate() !== day) return null;
    return d;
  }

  function normalizeYear(raw) {
    if (!raw) return null;
    const n = Number(raw);
    if (n >= 1000) return n;
    if (n >= 0 && n < 100) return 2000 + n; // "jan 15 27"
    return null;
  }

  function nextWeekday(from, targetDow, weeksAhead) {
    let delta = (targetDow - from.getDay() + 7) % 7;
    if (delta === 0) delta = 7; // "this saturday" said ON a Saturday means the coming one
    return addDays(from, delta + 7 * (weeksAhead || 0));
  }

  /**
   * Pulls a stay out of natural language. Returns {checkin, checkout, nights}
   * as YYYY-MM-DD strings, or null when no date is present.
   * A booking occupies [checkin, checkout) — checkout day is free again, which
   * is why a single date becomes a one-night stay.
   */
  function parseStay(text, today) {
    const q = " " + String(text || "").toLowerCase().replace(/[,]/g, " ") + " ";

    function oneNight(date) {
      if (!date) return null;
      return { checkin: ymd(date), checkout: ymd(addDays(date, 1)), nights: 1, assumedNights: true };
    }
    function span(a, b) {
      if (!a || !b) return null;
      if (b <= a) return oneNight(a);
      return { checkin: ymd(a), checkout: ymd(b), nights: Math.round((b - a) / 86400000), assumedNights: false };
    }

    // --- 1. Ranges spanning two month names: "dec 30 to jan 2" ---
    let m = q.match(new RegExp(
      "\\b(" + MONTH_ALT + ")\\s+(\\d{1,2})\\b[^a-z0-9]{0,6}(?:to|until|hanggang|til|thru|through|-|–)[^a-z0-9]{0,6}\\b(" + MONTH_ALT + ")\\s+(\\d{1,2})(?:\\s+(\\d{2,4}))?", "i"));
    if (m) {
      const y2 = normalizeYear(m[5]);
      const mi1 = MONTHS[m[1]], mi2 = MONTHS[m[3]];
      const start = makeDate(mi1, Number(m[2]), resolveYear(mi1, Number(m[2]), null, today));
      if (start) {
        // "Dec 30 to Jan 2" crosses the new year — the end month rolls forward.
        let endYear = y2 || start.getFullYear();
        if (!y2 && mi2 < mi1) endYear = start.getFullYear() + 1;
        return span(start, makeDate(mi2, Number(m[4]), endYear));
      }
    }

    // --- 2. Ranges inside one month: "jan 15-17", "jan 15 to 17" ---
    m = q.match(new RegExp(
      "\\b(" + MONTH_ALT + ")\\s+(\\d{1,2})\\s*(?:to|until|hanggang|til|thru|through|-|–)\\s*(\\d{1,2})(?:\\s+(\\d{2,4}))?\\b", "i"));
    if (m) {
      const mi = MONTHS[m[1]];
      const year = resolveYear(mi, Number(m[2]), normalizeYear(m[4]), today);
      return span(makeDate(mi, Number(m[2]), year), makeDate(mi, Number(m[3]), year));
    }

    // --- 3. Single date, month name first: "jan 15", "january 15 2027" ---
    m = q.match(new RegExp("\\b(" + MONTH_ALT + ")\\s+(\\d{1,2})(?:\\s+(\\d{2,4}))?\\b", "i"));
    if (m) {
      const mi = MONTHS[m[1]];
      const day = Number(m[2]);
      return oneNight(makeDate(mi, day, resolveYear(mi, day, normalizeYear(m[3]), today)));
    }

    // --- 4. Single date, day first: "15 jan", "15 enero" ---
    m = q.match(new RegExp("\\b(\\d{1,2})\\s+(" + MONTH_ALT + ")(?:\\s+(\\d{2,4}))?\\b", "i"));
    if (m) {
      const mi = MONTHS[m[2]];
      const day = Number(m[1]);
      return oneNight(makeDate(mi, day, resolveYear(mi, day, normalizeYear(m[3]), today)));
    }

    // --- 5. ISO: 2027-01-15, optionally a range ---
    m = q.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\s*(?:to|until|hanggang|-|–)\s*(\d{4})-(\d{1,2})-(\d{1,2})\b/);
    if (m) {
      return span(makeDate(Number(m[2]) - 1, Number(m[3]), Number(m[1])),
                  makeDate(Number(m[5]) - 1, Number(m[6]), Number(m[4])));
    }
    m = q.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
    if (m) return oneNight(makeDate(Number(m[2]) - 1, Number(m[3]), Number(m[1])));

    // --- 6. Slashed MM/DD[/YYYY] — the format the booking form itself uses ---
    m = q.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
    if (m) {
      const mi = Number(m[1]) - 1;
      const day = Number(m[2]);
      if (mi >= 0 && mi <= 11 && day >= 1 && day <= 31) {
        return oneNight(makeDate(mi, day, resolveYear(mi, day, normalizeYear(m[3]), today)));
      }
    }

    // --- 7. Relative phrases ---
    if (/\b(tonight|today|ngayong gabi|ngayon)\b/.test(q)) return oneNight(today);
    if (/\b(tomorrow|bukas)\b/.test(q)) return oneNight(addDays(today, 1));

    const weekendMatch = q.match(/\b(this|next|coming|sa susunod na|susunod na|ngayong)?\s*(weekend|katapusan ng linggo)\b/);
    if (weekendMatch) {
      const weeksAhead = /next|susunod/.test(weekendMatch[1] || "") ? 1 : 0;
      const sat = nextWeekday(today, 6, weeksAhead);
      return { checkin: ymd(sat), checkout: ymd(addDays(sat, 1)), nights: 1, assumedNights: true };
    }

    m = q.match(new RegExp("\\b(this|next|coming|sa|ngayong|susunod na)?\\s*(" + WEEKDAY_ALT + ")\\b", "i"));
    if (m) {
      const weeksAhead = /next|susunod/.test(m[1] || "") ? 1 : 0;
      return oneNight(nextWeekday(today, WEEKDAYS[m[2]], weeksAhead));
    }

    return null;
  }

  // ------------------------------------------------------------- matching

  function overlaps(aIn, aOut, bIn, bOut) {
    return aIn < bOut && aOut > bIn;
  }

  function freeUnits(feed, checkin, checkout) {
    return feed.cottages.filter(function (c) {
      return !feed.booked.some(function (b) {
        return String(b.cottageId) === String(c.id) && overlaps(checkin, checkout, b.checkin, b.checkout);
      });
    });
  }

  /** First upcoming date with at least one unit free for the same length of stay. */
  function nextOpening(feed, fromKey, nights) {
    const start = new Date(fromKey + "T00:00:00");
    for (let i = 1; i <= SEARCH_AHEAD_DAYS; i++) {
      const inDate = addDays(start, i);
      const checkin = ymd(inDate);
      const checkout = ymd(addDays(inDate, nights));
      if (freeUnits(feed, checkin, checkout).length) return { checkin, checkout };
    }
    return null;
  }

  // -------------------------------------------------------------- intent

  // Strong = unambiguously about a free slot. Weak = only counts alongside a date.
  const STRONG_AVAIL = /\b(available|availability|avail|vacant|vacancy|vacancies|bakante|bakanti|slot|slots|fully booked|may bakante|open dates)\b/;
  const WEAK_AVAIL = /\b(book|booked|booking|reserve|reservation|stay|overnight|free|open|check in|check-in|checkin|magbook|mag-book|tuloy)\b/;
  // Amenities and add-ons — "is the kayak available" is not a calendar question.
  const NOT_A_STAY = /\b(kayak|atv|utv|videoke|karaoke|wifi|wi-fi|generator|parking|menu|aircon|air con|guide|massage)\b/;

  function classify(query) {
    const q = " " + String(query || "").toLowerCase() + " ";
    if (NOT_A_STAY.test(q)) return "ignore";
    const strong = STRONG_AVAIL.test(q);
    const weak = WEAK_AVAIL.test(q);
    if (strong || weak) return strong ? "strong" : "weak";
    return "none";
  }

  // -------------------------------------------------------------- phrasing

  function phrases(lang) {
    const L = lang === "tl" || lang === "taglish" ? lang : "en";
    const BY_LANG = {
      en: {
        whichDate: "Sure! Which date are you looking at? You can say something like \"Jan 15\" or \"Dec 24 to 26\".",
        yesOne: function (d, units) { return "Good news — " + d + " is still open!\n\nAvailable: " + units + "\n\nWant me to take you to the booking form?"; },
        yesRange: function (a, b, n, units) { return "Good news — " + a + " to " + b + " (" + n + ") is still open!\n\nAvailable: " + units + "\n\nWant me to take you to the booking form?"; },
        noneOne: function (d) { return "Sorry po — " + d + " is already fully booked."; },
        noneRange: function (a, b) { return "Sorry po — " + a + " to " + b + " is already fully booked."; },
        altFound: function (d) { return "\n\nThe next open date I can see is " + d + ". Want to check another date?"; },
        altNone: "\n\nWould you like to try a different date?",
        oneNightNote: "\n\n(Checked as a 1-night stay. Tell me your check-out date if you're staying longer.)",
        bookNow: "Book Now",
      },
      tl: {
        whichDate: "Sige po! Anong petsa po ang tinitingnan niyo? Pwede niyong sabihin na \"Jan 15\" o \"Dec 24 to 26\".",
        yesOne: function (d, units) { return "Good news po — bakante pa ang " + d + "!\n\nAvailable: " + units + "\n\nGusto niyo po bang dalhin ko kayo sa booking form?"; },
        yesRange: function (a, b, n, units) { return "Good news po — bakante pa ang " + a + " hanggang " + b + " (" + n + ")!\n\nAvailable: " + units + "\n\nGusto niyo po bang dalhin ko kayo sa booking form?"; },
        noneOne: function (d) { return "Pasensya na po — fully booked na po ang " + d + "."; },
        noneRange: function (a, b) { return "Pasensya na po — fully booked na po ang " + a + " hanggang " + b + "."; },
        altFound: function (d) { return "\n\nAng pinakamalapit pong bakante ay " + d + ". Gusto niyo po bang mag-check ng ibang petsa?"; },
        altNone: "\n\nGusto niyo po bang subukan ang ibang petsa?",
        oneNightNote: "\n\n(Na-check po bilang 1 gabi. Sabihin niyo lang po ang check-out date kung mas matagal.)",
        bookNow: "Mag-book Na",
      },
      taglish: {
        whichDate: "Sure po! Anong date ang tinitingnan niyo? Pwede mong i-type na \"Jan 15\" or \"Dec 24 to 26\".",
        yesOne: function (d, units) { return "Good news — bakante pa ang " + d + "!\n\nAvailable: " + units + "\n\nGusto mo bang dalhin kita sa booking form?"; },
        yesRange: function (a, b, n, units) { return "Good news — bakante pa ang " + a + " to " + b + " (" + n + ")!\n\nAvailable: " + units + "\n\nGusto mo bang dalhin kita sa booking form?"; },
        noneOne: function (d) { return "Sorry po — fully booked na ang " + d + "."; },
        noneRange: function (a, b) { return "Sorry po — fully booked na ang " + a + " to " + b + "."; },
        altFound: function (d) { return "\n\nYung pinakamalapit na open date na nakikita ko is " + d + ". Gusto mong mag-check ng ibang date?"; },
        altNone: "\n\nGusto mong mag-try ng ibang date?",
        oneNightNote: "\n\n(Na-check as 1 night. Sabihin mo lang yung check-out date kung mas matagal.)",
        bookNow: "Book Now",
      },
    };
    return BY_LANG[L];
  }

  function nightsLabel(n, lang) {
    if (lang === "tl") return n + (n === 1 ? " gabi" : " gabi");
    return n + (n === 1 ? " night" : " nights");
  }

  // ---------------------------------------------------------------- answer

  /**
   * Returns a chat response for an availability question, or null when the
   * question isn't one (or when the feed isn't configured / is unreachable),
   * so the caller falls through to normal FAQ/AI routing.
   */
  async function answer(query) {
    const intent = classify(query);
    if (intent === "ignore" || intent === "none") return null;

    const lang = global.CampEnokiI18n.detectLanguage(query);
    const p = phrases(lang);
    const stay = parseStay(query, startOfToday());

    // Availability asked with no date at all — ask for one rather than let the
    // FAQ engine answer with a generic blurb.
    if (!stay) {
      if (intent !== "strong") return null;
      return { type: "answer", text: p.whichDate, media: [], buttons: [], lang, source: "availability" };
    }

    let feed;
    try {
      feed = await getFeed();
    } catch (e) {
      console.warn("Availability feed unavailable, falling back:", e);
      return null;
    }
    if (!feed) return null;

    const free = freeUnits(feed, stay.checkin, stay.checkout);
    const buttons = [{ label: p.bookNow, action: "open-booking" }];
    const inPretty = prettyDate(stay.checkin);
    const outPretty = prettyDate(stay.checkout);

    if (free.length) {
      const names = free.map(function (c) { return c.name; }).join(", ");
      const text = stay.nights === 1
        ? p.yesOne(inPretty, names)
        : p.yesRange(inPretty, outPretty, nightsLabel(stay.nights, lang), names);
      return {
        type: "answer",
        text: text + (stay.assumedNights ? p.oneNightNote : ""),
        media: [], buttons, lang, source: "availability",
      };
    }

    const alt = nextOpening(feed, stay.checkin, stay.nights);
    const base = stay.nights === 1 ? p.noneOne(inPretty) : p.noneRange(inPretty, outPretty);
    return {
      type: "answer",
      text: base + (alt ? p.altFound(prettyDate(alt.checkin)) : p.altNone),
      media: [], buttons, lang, source: "availability",
    };
  }

  global.CampEnokiAvailability = {
    answer,
    // Exported for the test harness / debugging in the console.
    _parseStay: parseStay,
    _classify: classify,
    _freeUnits: freeUnits,
    _nextOpening: nextOpening,
    _ymd: ymd,
  };
})(window);
