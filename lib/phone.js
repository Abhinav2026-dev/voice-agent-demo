// Phone number helpers. Numbers are stored and dialed in E.164 form, for example +14155550123.

function parsePhone(input, allowedPrefixes = ['+1']) {
  const raw = String(input ?? '').trim();
  if (!raw) return { ok: false, reason: 'empty' };

  let digits = raw.replace(/[^\d+]/g, '');
  if (digits.startsWith('00')) digits = '+' + digits.slice(2);
  if (!digits.startsWith('+')) {
    const only = digits.replace(/\D/g, '');
    if (only.length === 10) digits = '+1' + only;                          // 4155550123 -> US or Canada
    else if (only.length === 11 && only.startsWith('1')) digits = '+' + only;
    else return { ok: false, reason: 'format' };
  }
  if (!/^\+[1-9]\d{7,14}$/.test(digits)) return { ok: false, reason: 'format' };
  // US and Canada numbers follow one plan: area code and exchange cannot start with 0 or 1.
  if (digits.startsWith('+1') && !/^\+1[2-9]\d{2}[2-9]\d{6}$/.test(digits)) return { ok: false, reason: 'format' };
  // Indian mobile numbers: 10 digits, first digit 6-9.
  if (digits.startsWith('+91') && !/^\+91[6-9]\d{9}$/.test(digits)) return { ok: false, reason: 'format' };

  return { ok: true, e164: digits, allowedCountry: allowedPrefixes.some((p) => digits.startsWith(p)) };
}

// +14155550123 -> +1•••••••23 (for logs and screens)
function maskPhone(e164) {
  const s = String(e164 || '');
  return s.length < 6 ? '•••' : s.slice(0, 2) + '•'.repeat(s.length - 4) + s.slice(-2);
}

module.exports = { parsePhone, maskPhone };
