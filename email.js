'use strict';
/**
 * VIVISKINCARE — transactional email
 *
 * Sends the three emails the business actually needs:
 *   • order confirmation          (customer paid, wants reassurance)
 *   • order status update         (admin marks it shipped/delivered)
 *   • newsletter welcome          (sign-up promise: 10% off, code VIVI10)
 *
 * Configuration comes from the environment only — never from the browser:
 *   SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS,
 *   MAIL_FROM, MAIL_REPLY_TO
 *
 * MAIL_TRANSPORT=outbox writes every message to data/mail-outbox.jsonl
 * instead of sending it. That is how the templates are previewed and
 * verified without a live mail server.
 *
 * A missing or broken mail server must never fail an order: every send
 * returns { sent: false, reason } instead of throwing, and the caller
 * logs it.
 */

const fs = require('fs');
const path = require('path');

const OUTBOX_FILE = path.join(__dirname, 'data', 'mail-outbox.jsonl');

// The site's light palette (index.html :root) — the email reuses the brand
// colours so it looks like it came from the shop.
const C = {
  ink: '#1A1A1A',
  inkLight: '#4A4A4A',
  muted: '#8A8A8A',
  paper: '#FAFAF8',
  warm: '#F5F0EB',
  sage: '#7D9E78',
  sageDark: '#5B7A56',
  sageLight: '#A8C4A0',
  sand: '#E8DDD3',
  bloom: '#C4876E'
};

const SITE = {
  name: 'VIVISKINCARE',
  tagline: 'Honest skincare, made in Ghana.',
  supportEmail: 'jenocks100@gmail.com',
  supportWhatsApp: '+1 587 205 9740',
  welcomeCode: 'VIVI10'
};

const STATUS_COPY = {
  pending: ['We have your order', 'We are confirming your payment and preparing your items.'],
  confirmed: ['Your order is confirmed', 'Payment is confirmed and your items are being packed.'],
  shipped: ['Your order is on the way', 'Your parcel has left us and is heading to you.'],
  delivered: ['Your order has been delivered', 'We hope you love it — your skin is about to be very happy.'],
  cancelled: ['Your order was cancelled', 'This order has been cancelled. If you were charged, the amount is released back to you.'],
  refunded: ['Your order was refunded', 'The amount has been returned to your original payment method.']
};

// ── Config ──────────────────────────────────────────────────────────────
function loadMailConfig() {
  const host = (process.env.SMTP_HOST || '').trim();
  const port = parseInt(process.env.SMTP_PORT, 10) || 587;
  const secure = process.env.SMTP_SECURE !== undefined
    ? process.env.SMTP_SECURE === 'true'
    : port === 465;
  const user = (process.env.SMTP_USER || '').trim();
  const pass = process.env.SMTP_PASS || '';
  const from = (process.env.MAIL_FROM || '').trim() || user;
  const transport = (process.env.MAIL_TRANSPORT || '').trim().toLowerCase();
  const usable = transport === 'outbox' || (!!host && !!from && (!user || !!pass));
  return {
    host, port, secure, user, pass, from, transport,
    replyTo: (process.env.MAIL_REPLY_TO || '').trim() || from,
    configured: usable
  };
}

function mailStatus() {
  const cfg = loadMailConfig();
  return {
    configured: cfg.configured,
    mode: cfg.transport === 'outbox' ? 'outbox' : (cfg.configured ? 'smtp' : 'off'),
    host: cfg.host || null,
    port: cfg.port,
    from: cfg.from || null,
    outboxFile: cfg.transport === 'outbox' ? OUTBOX_FILE : null
  };
}

// ── Formatting helpers ──────────────────────────────────────────────────
function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function money(amount) {
  const n = Number(amount);
  return '₵' + (isFinite(n) ? n.toFixed(2) : '0.00');
}

function formatDate(value) {
  const d = value ? new Date(value) : new Date();
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

// ── Layout ──────────────────────────────────────────────────────────────
function layout(opts) {
  const { heading, intro, body, ctaLabel, ctaUrl, footerNote } = opts;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(opts.subject || SITE.name)}</title>
</head>
<body style="margin:0;padding:0;background:${C.warm};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:${C.ink};">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(opts.preheader || '')}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.warm};padding:28px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:${C.paper};border:1px solid ${C.sand};border-radius:16px;overflow:hidden;">
        <tr><td style="padding:28px 32px 20px;border-bottom:1px solid ${C.sand};">
          <div style="font-size:13px;letter-spacing:.28em;text-transform:uppercase;color:${C.sageDark};font-weight:600;">${escapeHtml(SITE.name)}</div>
          <div style="margin-top:6px;font-size:12px;color:${C.muted};">${escapeHtml(SITE.tagline)}</div>
        </td></tr>
        <tr><td style="padding:28px 32px 8px;">
          <h1 style="margin:0 0 12px;font-size:23px;line-height:1.3;font-weight:600;letter-spacing:-.01em;">${escapeHtml(heading)}</h1>
          ${intro ? `<p style="margin:0 0 18px;font-size:15px;line-height:1.65;color:${C.inkLight};">${escapeHtml(intro)}</p>` : ''}
        </td></tr>
        <tr><td style="padding:0 32px 24px;">${body}</td></tr>
        ${ctaUrl ? `<tr><td style="padding:0 32px 28px;">
          <a href="${escapeHtml(ctaUrl)}" style="display:inline-block;background:${C.sageDark};color:#fff;text-decoration:none;font-size:12px;letter-spacing:.12em;text-transform:uppercase;font-weight:600;padding:14px 26px;border-radius:999px;">${escapeHtml(ctaLabel || 'View details')}</a>
        </td></tr>` : ''}
        <tr><td style="padding:22px 32px;background:${C.warm};border-top:1px solid ${C.sand};font-size:12px;line-height:1.7;color:${C.muted};">
          ${footerNote ? `<p style="margin:0 0 10px;color:${C.inkLight};">${escapeHtml(footerNote)}</p>` : ''}
          <p style="margin:0;">Questions? Reply to this email or reach us on WhatsApp
            <a href="https://wa.me/15872059740" style="color:${C.sageDark};">${escapeHtml(SITE.supportWhatsApp)}</a>.</p>
        </td></tr>
      </table>
      <p style="max-width:560px;margin:16px auto 0;font-size:11px;color:${C.muted};">
        ${escapeHtml(SITE.name)} &middot; You are receiving this because you shopped with us or signed up for our newsletter.
      </p>
    </td></tr>
  </table>
</body>
</html>`;
}

function detailRow(label, value, strong) {
  return `<tr>
    <td style="padding:7px 0;font-size:14px;color:${C.inkLight};">${escapeHtml(label)}</td>
    <td align="right" style="padding:7px 0;font-size:14px;color:${strong ? C.ink : C.inkLight};font-weight:${strong ? '600' : '400'};">${escapeHtml(value)}</td>
  </tr>`;
}

function itemRows(items) {
  return (items || []).map((it) => `<tr>
    <td style="padding:12px 0;border-bottom:1px solid ${C.sand};font-size:14px;color:${C.ink};">
      ${escapeHtml(it.name || '')}
      <span style="color:${C.muted};"> &times; ${escapeHtml(it.qty || 1)}</span>
    </td>
    <td align="right" style="padding:12px 0;border-bottom:1px solid ${C.sand};font-size:14px;color:${C.ink};white-space:nowrap;">
      ${escapeHtml(money(Number(it.price || 0) * Number(it.qty || 1)))}
    </td>
  </tr>`).join('');
}

// ── Templates ───────────────────────────────────────────────────────────
function orderConfirmation(order) {
  const d = order.delivery || {};
  const pay = order.payment || {};
  const total = order.chargeTotal || order.total || 0;
  const address = [d.address, d.city, d.region, d.country].filter(Boolean).join(', ');

  const rows = [];
  rows.push(detailRow('Subtotal', money(order.subtotal != null ? order.subtotal : total)));
  if (Number(order.discount) > 0) rows.push(detailRow('Discount' + (order.couponCode ? ' (' + order.couponCode + ')' : ''), '−' + money(order.discount)));
  if (Number(order.pointsDiscount) > 0) rows.push(detailRow('Loyalty points', '−' + money(order.pointsDiscount)));
  if (Number(order.shipping) > 0) rows.push(detailRow('Delivery', money(order.shipping)));
  else rows.push(detailRow('Delivery', 'Free'));
  if (Number(order.fee) > 0) rows.push(detailRow('Payment fee', money(order.fee)));
  rows.push(detailRow('Total', money(total), true));

  const body = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
      <tr><td style="padding:14px 16px;background:${C.warm};border-radius:10px;font-size:13px;color:${C.inkLight};">
        <strong style="color:${C.ink};">${escapeHtml(order.id || '')}</strong>
        &nbsp;&middot;&nbsp; Tracking <strong style="color:${C.ink};">${escapeHtml(order.trackingNumber || '')}</strong>
        &nbsp;&middot;&nbsp; ${escapeHtml(formatDate(order.date))}
      </td></tr>
    </table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:18px;">
      ${itemRows(order.items)}
      <tr><td colspan="2" style="height:8px;"></td></tr>
      ${rows.join('')}
    </table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:22px;">
      <tr><td style="padding:14px 16px;border:1px solid ${C.sand};border-radius:10px;font-size:13px;line-height:1.75;color:${C.inkLight};">
        <strong style="color:${C.ink};">Delivering to</strong><br>
        ${escapeHtml(d.name || '')}${d.phone ? ' &middot; ' + escapeHtml(d.phone) : ''}<br>
        ${address ? escapeHtml(address) + '<br>' : ''}
        ${d.notes ? '<span style="color:' + C.muted + ';">Note: ' + escapeHtml(d.notes) + '</span><br>' : ''}
        <strong style="color:${C.ink};">Paying with</strong> ${escapeHtml(pay.method || 'Mobile Money')}
        ${pay.reference ? '<br><span style="color:' + C.muted + ';">Reference ' + escapeHtml(pay.reference) + '</span>' : ''}
      </td></tr>
    </table>`;

  const text = [
    'Hi ' + (d.name || 'there') + ',',
    '',
    'Thanks for your ' + SITE.name + ' order ' + (order.id || '') + '.',
    '',
    (order.items || []).map((it) => '  ' + (it.name || '') + ' x' + (it.qty || 1) + ' — ' + money(Number(it.price || 0) * Number(it.qty || 1))).join('\n'),
    '',
    'Total: ' + money(total),
    'Tracking: ' + (order.trackingNumber || ''),
    'Delivering to: ' + [d.name, d.address, d.city, d.region, d.country].filter(Boolean).join(', '),
    '',
    'Questions? Reply to this email.',
    SITE.name + ' — ' + SITE.tagline
  ].join('\n');

  return {
    subject: 'Your ' + SITE.name + ' order ' + (order.id || '') + ' is confirmed',
    preheader: 'Order ' + (order.id || '') + ' confirmed — tracking ' + (order.trackingNumber || ''),
    html: layout({
      subject: 'Your ' + SITE.name + ' order ' + (order.id || '') + ' is confirmed',
      preheader: 'Order ' + (order.id || '') + ' confirmed',
      heading: 'Thank you for your order',
      intro: 'Hi ' + (d.name || 'there') + ', we have your order and we are getting it ready. Here is a summary of what is on its way to you.',
      body,
      ctaLabel: 'Track your order',
      ctaUrl: SITE.trackUrl ? SITE.trackUrl(order) : null
    }),
    text
  };
}

function orderStatusUpdate(order) {
  const status = String(order.status || '').toLowerCase();
  const copy = STATUS_COPY[status] || ['Your order has been updated', 'We have updated your order — here are the latest details.'];
  const d = order.delivery || {};

  const body = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
      <tr><td style="padding:14px 16px;background:${C.warm};border-radius:10px;font-size:13px;color:${C.inkLight};">
        <strong style="color:${C.ink};">${escapeHtml(order.id || '')}</strong>
        &nbsp;&middot;&nbsp; Tracking <strong style="color:${C.ink};">${escapeHtml(order.trackingNumber || '')}</strong>
      </td></tr>
    </table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;">
      <tr><td style="padding:0 0 8px;font-size:13px;color:${C.muted};">Status</td>
        <td align="right" style="padding:0 0 8px;font-size:14px;font-weight:600;color:${C.sageDark};text-transform:capitalize;">${escapeHtml(status)}</td></tr>
      <tr><td style="padding:0 0 8px;font-size:13px;color:${C.muted};">Total</td>
        <td align="right" style="padding:0 0 8px;font-size:14px;color:${C.ink};">${escapeHtml(money(order.chargeTotal || order.total || 0))}</td></tr>
      <tr><td style="padding:0;font-size:13px;color:${C.muted};">Delivering to</td>
        <td align="right" style="padding:0;font-size:14px;color:${C.ink};">${escapeHtml(d.city || d.region || d.country || '')}</td></tr>
    </table>`;

  const text = [
    'Hi ' + (d.name || 'there') + ',',
    '',
    copy[0] + '.',
    copy[1],
    '',
    'Order: ' + (order.id || ''),
    'Status: ' + status,
    'Tracking: ' + (order.trackingNumber || ''),
    '',
    'Questions? Reply to this email.',
    SITE.name + ' — ' + SITE.tagline
  ].join('\n');

  return {
    subject: 'Order ' + (order.id || '') + ' is now ' + status,
    preheader: copy[1],
    html: layout({
      subject: 'Order ' + (order.id || '') + ' is now ' + status,
      preheader: copy[1],
      heading: copy[0],
      intro: copy[1],
      body
    }),
    text
  };
}

function newsletterWelcome(email, name) {
  const body = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
      <tr><td style="padding:22px 20px;background:${C.warm};border-radius:12px;text-align:center;">
        <div style="font-size:12px;letter-spacing:.2em;text-transform:uppercase;color:${C.muted};">Your welcome code</div>
        <div style="margin:10px 0 6px;font-size:30px;letter-spacing:.08em;font-weight:700;color:${C.ink};">${escapeHtml(SITE.welcomeCode)}</div>
        <div style="font-size:14px;color:${C.inkLight};">10% off your first order</div>
      </td></tr>
    </table>
    <p style="margin:20px 0 0;font-size:15px;line-height:1.7;color:${C.inkLight};">
      Use the code at checkout. It works on every product — including the
      <a href="#" style="color:${C.sageDark};">Complete Glow Set</a> if you are building a full routine.
    </p>`;

  const text = [
    'Hi' + (name ? ' ' + name : '') + ',',
    '',
    'Welcome to ' + SITE.name + '.',
    '',
    'Your 10% off code: ' + SITE.welcomeCode,
    '',
    'Use it at checkout on your first order.',
    '',
    'We send one honest email a month — skincare tips and new products. No spam, unsubscribe anytime.',
    SITE.name + ' — ' + SITE.tagline
  ].join('\n');

  return {
    subject: 'Welcome to ' + SITE.name + ' — here is your 10% off code',
    preheader: 'Your welcome code ' + SITE.welcomeCode + ' is worth 10% off your first order',
    html: layout({
      subject: 'Welcome to ' + SITE.name,
      preheader: 'Your 10% off code',
      heading: 'Welcome to ' + SITE.name,
      intro: (name ? 'Hi ' + name + ', ' : '') + 'thanks for joining our list. Here is something for your first order.',
      body
    }),
    text
  };
}

// ── Sending ─────────────────────────────────────────────────────────────
let _transport = null;
function smtpTransport(cfg) {
  if (!_transport) {
    // eslint-disable-next-line global-require
    const nodemailer = require('nodemailer');
    _transport = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined
    });
  }
  return _transport;
}

function writeOutbox(entry) {
  try {
    const dir = path.dirname(OUTBOX_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(OUTBOX_FILE, JSON.stringify(entry) + '\n', 'utf8');
    return true;
  } catch (e) {
    console.error('[email] could not write to the outbox:', e.message);
    return false;
  }
}

// Never throws — a mail failure must not break the order it describes.
async function sendMail(opts) {
  const to = String(opts.to || '').trim();
  if (!to) return { sent: false, reason: 'no recipient address' };
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return { sent: false, reason: 'recipient address is not valid' };

  const cfg = loadMailConfig();
  if (!cfg.configured) {
    return { sent: false, reason: 'SMTP is not configured — set SMTP_HOST and MAIL_FROM on the server' };
  }

  if (cfg.transport === 'outbox') {
    const ok = writeOutbox({ at: new Date().toISOString(), to, subject: opts.subject, text: opts.text, html: opts.html });
    return ok ? { sent: true, outbox: true } : { sent: false, reason: 'could not write to the outbox' };
  }

  try {
    const info = await smtpTransport(cfg).sendMail({
      from: cfg.from,
      to,
      subject: opts.subject,
      text: opts.text,
      html: opts.html,
      replyTo: cfg.replyTo || undefined
    });
    return { sent: true, messageId: info && info.messageId };
  } catch (e) {
    return { sent: false, reason: e.message };
  }
}

async function sendOrderConfirmation(order) {
  const to = (order.delivery && order.delivery.email) || '';
  if (!to) return { sent: false, reason: 'order has no delivery e-mail' };
  const tpl = orderConfirmation(order);
  return sendMail({ to, subject: tpl.subject, text: tpl.text, html: tpl.html });
}

async function sendOrderStatusUpdate(order) {
  const to = (order.delivery && order.delivery.email) || '';
  if (!to) return { sent: false, reason: 'order has no delivery e-mail' };
  const tpl = orderStatusUpdate(order);
  return sendMail({ to, subject: tpl.subject, text: tpl.text, html: tpl.html });
}

async function sendNewsletterWelcome(email, name) {
  const to = String(email || '').trim();
  if (!to) return { sent: false, reason: 'no e-mail address' };
  const tpl = newsletterWelcome(to, name);
  return sendMail({ to, subject: tpl.subject, text: tpl.text, html: tpl.html });
}

module.exports = {
  mailStatus,
  sendMail,
  sendOrderConfirmation,
  sendOrderStatusUpdate,
  sendNewsletterWelcome,
  money,
  escapeHtml,
  SITE,
  OUTBOX_FILE
};
