export const DEFAULT_STORE_TIMEZONE = "Asia/Phnom_Penh";

const WEEKDAY_MAP = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function parseTimeTokenToMinutes(token, isEnd = false) {
  const cleaned = String(token || "").trim().toUpperCase();
  const match = cleaned.match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?$/);
  if (!match) return null;

  let hour = Number(match[1]);
  const minute = match[2] !== undefined ? Number(match[2]) : 0;
  const meridiem = match[3] || null;

  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return null;
  }

  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    if (meridiem === "AM") {
      hour = hour === 12 ? 0 : hour;
    } else {
      hour = hour === 12 ? 12 : hour + 12;
    }
  } else {
    if (hour < 0 || hour > 24) return null;
    if (hour === 24 && minute !== 0) return null;
  }

  let total = hour * 60 + minute;
  // Treat 00:00 as midnight closing time (24:00) when used as the end of a range
  if (isEnd && total === 0) {
    total = 24 * 60;
  }
  return total;
}

/**
 * Parse a branch opening-hours string such as "10:00 - 22:00", "12:00 - 00:00",
 * "10:00 AM - 10:00 PM", or "Closed".
 */
export function parseHoursRange(rawRange) {
  if (rawRange === null || rawRange === undefined) return null;
  const text = String(rawRange).trim();
  if (!text) return null;
  if (/^closed$/i.test(text)) {
    return { closed: true, openMinutes: null, closeMinutes: null, label: "Closed" };
  }
  if (/^24\s*h(?:ours?)?$/i.test(text)) {
    return { closed: false, openMinutes: 0, closeMinutes: 24 * 60, label: "24 hours" };
  }

  const parts = text.split(/\s*(?:-|–|—|to)\s*/i);
  if (parts.length !== 2) return null;

  const openMinutes = parseTimeTokenToMinutes(parts[0], false);
  const closeMinutes = parseTimeTokenToMinutes(parts[1], true);
  if (openMinutes === null || closeMinutes === null || closeMinutes <= openMinutes) {
    return null;
  }

  return {
    closed: false,
    openMinutes,
    closeMinutes,
    label: text,
  };
}

/**
 * Extract local calendar parts (year, month, day, hour, minute, weekday) in `timeZone`.
 */
export function getLocalDateParts(date, timeZone = DEFAULT_STORE_TIMEZONE) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  const parts = {};
  for (const p of formatter.formatToParts(date)) {
    parts[p.type] = p.value;
  }
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour,
    minute,
    weekday: WEEKDAY_MAP[parts.weekday],
    localIso: `${parts.year}-${parts.month}-${parts.day}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  };
}

/**
 * Convert a local wall-clock string ("YYYY-MM-DDTHH:mm") in `timeZone` into a UTC Date.
 */
export function parseLocalDateTimeToUtc(localStr, timeZone = DEFAULT_STORE_TIMEZONE) {
  const m = String(localStr || "")
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] ? Number(m[6]) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  // Initial UTC guess, then adjust by the timezone's offset at that instant
  const utcGuessMs = Date.UTC(year, month - 1, day, hour, minute, second);
  const guessDate = new Date(utcGuessMs);
  const zoned = getLocalDateParts(guessDate, timeZone);
  const zonedAsUtcMs = Date.UTC(zoned.year, zoned.month - 1, zoned.day, zoned.hour, zoned.minute, second);
  const offsetMs = zonedAsUtcMs - utcGuessMs;
  const corrected = new Date(utcGuessMs - offsetMs);

  // Verify calendar didn't overflow (e.g. Feb 30)
  const check = getLocalDateParts(corrected, timeZone);
  if (check.year !== year || check.month !== month || check.day !== day || check.hour !== hour || check.minute !== minute) {
    return null;
  }
  return corrected;
}

export function normalizePhoneNumber(rawPhone) {
  const cleaned = String(rawPhone || "").trim();
  const digits = cleaned.replace(/\D/g, "");
  if (!cleaned || digits.length < 7 || digits.length > 15 || !/^[+\d\s\-()]+$/.test(cleaned)) {
    return { valid: false, error: "Please enter a valid contact phone number (7–15 digits)." };
  }
  return { valid: true, phone: cleaned };
}

/**
 * Validate a customer's requested fulfillment time against the selected branch's
 * local opening hours on the server BEFORE issuing ABA KHQR.
 */
export function validateRequestedTimeForBranch({
  location,
  requestedTime,
  now = new Date(),
  timeZone = DEFAULT_STORE_TIMEZONE,
}) {
  if (!location) {
    return {
      valid: false,
      code: "INVALID_BRANCH",
      error: "Selected branch was not found.",
    };
  }
  if (String(location.status || "").toLowerCase() !== "open") {
    return {
      valid: false,
      code: "BRANCH_CLOSED",
      error: `${location.name} is currently closed. Please select another branch.`,
    };
  }

  const raw = String(requestedTime || "").trim();
  if (!raw) {
    return {
      valid: false,
      code: "MISSING_REQUESTED_TIME",
      error: "Please select a requested pickup or delivery time.",
    };
  }

  // Support both timezone-less local "YYYY-MM-DDTHH:mm" and full ISO strings with offset/Z
  let targetDate = null;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      targetDate = parsed;
    }
  } else {
    targetDate = parseLocalDateTimeToUtc(raw, timeZone);
  }

  if (!targetDate) {
    return {
      valid: false,
      code: "INVALID_REQUESTED_TIME",
      error: "Requested time format is invalid. Please choose a valid date and time.",
    };
  }

  // Allow 60 seconds of clock tolerance for "now"
  if (targetDate.getTime() < now.getTime() - 60 * 1000) {
    return {
      valid: false,
      code: "REQUESTED_TIME_IN_PAST",
      error: "Requested time cannot be in the past. Please choose a future time within branch opening hours.",
    };
  }

  const localParts = getLocalDateParts(targetDate, timeZone);
  const isWeekend = localParts.weekday === 0 || localParts.weekday === 6;
  const rawSchedule = isWeekend
    ? (location.hours_sat_sun || location.hours_mon_fri)
    : (location.hours_mon_fri || location.hours_sat_sun);

  const range = parseHoursRange(rawSchedule);
  if (!range) {
    return {
      valid: false,
      code: "BRANCH_HOURS_UNCONFIGURED",
      error: `Opening hours for ${location.name} are not configured. Please choose another branch.`,
    };
  }

  if (range.closed) {
    return {
      valid: false,
      code: "BRANCH_CLOSED_ON_DAY",
      error: `${location.name} is closed on the selected day. Please choose another time or branch.`,
    };
  }

  const requestedMinutes = localParts.hour * 60 + localParts.minute;
  if (requestedMinutes < range.openMinutes || requestedMinutes >= range.closeMinutes) {
    return {
      valid: false,
      code: "OUTSIDE_BRANCH_HOURS",
      error: `Requested time (${String(localParts.hour).padStart(2, "0")}:${String(localParts.minute).padStart(2, "0")}) is outside ${location.name}'s ${isWeekend ? "Sat–Sun" : "Mon–Fri"} opening hours (${range.label}, ${timeZone}). Please choose another time or branch.`,
    };
  }

  return {
    valid: true,
    requestedTimeDate: targetDate,
    requestedTimeIso: targetDate.toISOString(),
    requestedTimeLocal: localParts.localIso,
    windowLabel: range.label,
    timeZone,
  };
}
