/**
 * Zoho Mail SMTP Support Notification Module (SEC-10, SEC-20, SEC-24)
 *
 * STATUS: DORMANT / DISABLED BY DEFAULT (`SUPPORT_EMAIL_ENABLED !== 'true'`).
 * Do NOT enable in production until Zoho SMTP credentials and DNS (SPF/DKIM/DMARC) are provisioned.
 *
 * Security Guarantees:
 * - Strict TLS certificate verification enforced (`rejectUnauthorized: true`, `minVersion: 'TLSv1.2'`, `requireTLS: true`).
 * - Official Zoho SMTP hostname allowlist enforced (`validateZohoSmtpHost`).
 * - Email address validation & CR/LF header-injection stripping.
 * - Fails safely when misconfigured (never simulates success or leaks credentials/PII).
 * - Uses structured redacting logger (never logs credentials, raw ticket bodies, or unmasked emails).
 */

import nodemailer from 'nodemailer';
import type { SupportTicket } from '../types';
import { validateZohoSmtpHost } from './envSecurity';
import { createSecureLogger } from './secureLogger';

const logger = createSecureLogger('supportMail');

export interface SupportEmailPayload {
  event: 'ticket_created' | 'support_reply' | 'user_reply' | 'ticket_resolved';
  ticket: SupportTicket;
  messageContent?: string;
  senderName?: string;
  isInternalNote?: boolean;
}

export interface SupportEmailResult {
  success: boolean;
  emailSent: boolean;
  code?: string;
  message?: string;
  userEmailSent?: boolean;
  supportInboxEmailSent?: boolean;
}

const VALID_EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}$/;
const ALLOWED_TLS_PORTS = new Set([465, 587]);

function sanitizeEmailHeaderValue(value: string, maxLen = 200): string {
  return String(value || '')
    .replace(/[\r\n\u0000]/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function validateSafeEmail(email: string | undefined): string | null {
  if (!email || typeof email !== 'string') return null;
  const cleaned = sanitizeEmailHeaderValue(email, 254);
  if (!VALID_EMAIL_RE.test(cleaned)) return null;
  return cleaned;
}

/**
 * Builds strict TLS SMTP options for Zoho Mail.
 * Exported for automated security verification (guarantees rejectUnauthorized is ALWAYS true).
 */
export function buildZohoSmtpTransportConfig(env: Record<string, string | undefined> = process.env): {
  ok: true;
  config: {
    host: string;
    port: number;
    secure: boolean;
    requireTLS: true;
    connectionTimeout: number;
    greetingTimeout: number;
    socketTimeout: number;
    auth: { user: string; pass: string };
    tls: { rejectUnauthorized: true; minVersion: 'TLSv1.2'; servername: string };
  };
} | { ok: false; code: string; reason: string } {
  const user = env.ZOHO_MAIL_USER?.trim();
  const pass = env.ZOHO_MAIL_PASSWORD;

  if (!user || !pass) {
    return {
      ok: false,
      code: 'SMTP_CREDENTIALS_MISSING',
      reason: 'Zoho Mail SMTP credentials are not configured on the server.'
    };
  }

  const hostCheck = validateZohoSmtpHost(env.ZOHO_MAIL_HOST);
  if (!hostCheck.valid || !hostCheck.normalizedHost) {
    return {
      ok: false,
      code: 'INVALID_SMTP_HOST',
      reason: hostCheck.reason || 'Invalid Zoho SMTP host.'
    };
  }

  const rawPort = Number(env.ZOHO_MAIL_PORT || 465);
  if (!Number.isInteger(rawPort) || !ALLOWED_TLS_PORTS.has(rawPort)) {
    return {
      ok: false,
      code: 'INVALID_SMTP_PORT',
      reason: 'ZOHO_MAIL_PORT must be 465 (SMTPS) or 587 (STARTTLS).'
    };
  }

  return {
    ok: true,
    config: {
      host: hostCheck.normalizedHost,
      port: rawPort,
      secure: rawPort === 465,
      requireTLS: true,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
      auth: { user, pass },
      tls: {
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        servername: hostCheck.normalizedHost
      }
    }
  };
}

function escapeHtml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Generates branded bilingual HTML template for La3ib notifications
 */
function generateBilingualEmailHtml(options: {
  headlineEn: string;
  headlineAr: string;
  leadEn: string;
  leadAr: string;
  ticket: SupportTicket;
  messageBody?: string;
}): string {
  const { headlineEn, headlineAr, leadEn, leadAr, ticket, messageBody } = options;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(ticket.ticketNumber)} - ${escapeHtml(headlineEn)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #F8FAFC; margin: 0; padding: 24px; color: #0F172A; }
    .card { max-width: 600px; margin: 0 auto; background: #FFFFFF; border-radius: 16px; border: 1px solid #E2E8F0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05); }
    .header { background: #06135B; padding: 24px 32px; color: #FFFFFF; }
    .logo { font-size: 20px; font-weight: 900; letter-spacing: -0.5px; }
    .logo span { color: #05BCD1; }
    .badge { display: inline-block; background: rgba(5, 188, 209, 0.15); color: #05BCD1; padding: 4px 10px; border-radius: 9999px; font-size: 11px; font-weight: 700; margin-top: 8px; border: 1px solid rgba(5, 188, 209, 0.3); }
    .content { padding: 32px; }
    .headline { font-size: 18px; font-weight: 800; color: #06135B; margin: 0 0 8px 0; }
    .lead { font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 20px 0; }
    .rtl-block { direction: rtl; text-align: right; margin-top: 16px; padding-top: 16px; border-top: 1px dashed #E2E8F0; font-family: 'Segoe UI', Tahoma, Arial, sans-serif; }
    .rtl-headline { font-size: 17px; font-weight: 800; color: #06135B; margin: 0 0 6px 0; }
    .rtl-lead { font-size: 14px; color: #475569; line-height: 1.6; margin: 0; }
    .meta-box { background: #F1F5F9; border-radius: 12px; padding: 16px; margin: 20px 0; font-size: 13px; }
    .meta-row { display: flex; justify-content: space-between; margin-bottom: 8px; }
    .meta-row:last-child { margin-bottom: 0; }
    .meta-label { color: #64748B; font-weight: 600; }
    .meta-value { color: #0F172A; font-weight: 700; }
    .message-box { background: #EEF3F9; border-left: 4px solid #3A60AA; padding: 16px; border-radius: 8px; margin: 20px 0; font-size: 13px; color: #1E293B; line-height: 1.6; white-space: pre-wrap; }
    .footer { background: #F8FAFC; padding: 20px 32px; border-top: 1px solid #E2E8F0; font-size: 11px; color: #94A3B8; text-align: center; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div class="logo">La3ib | <span>لاعب</span></div>
      <div class="badge">Ticket #${escapeHtml(ticket.ticketNumber)}</div>
    </div>
    <div class="content">
      <h2 class="headline">${escapeHtml(headlineEn)}</h2>
      <p class="lead">${escapeHtml(leadEn)}</p>

      <div class="meta-box">
        <div class="meta-row">
          <span class="meta-label">Subject / الموضوع:</span>
          <span class="meta-value">${escapeHtml(ticket.subject)}</span>
        </div>
        <div class="meta-row">
          <span class="meta-label">Category / التصنيف:</span>
          <span class="meta-value">${escapeHtml((ticket.category || 'general_question').replace(/_/g, ' '))}</span>
        </div>
        <div class="meta-row">
          <span class="meta-label">Status / الحالة:</span>
          <span class="meta-value">${escapeHtml((ticket.status || 'open').toUpperCase())}</span>
        </div>
        ${ticket.priority ? `
        <div class="meta-row">
          <span class="meta-label">Priority / الأولوية:</span>
          <span class="meta-value">${escapeHtml(ticket.priority.toUpperCase())}</span>
        </div>` : ''}
      </div>

      ${messageBody ? `
        <div class="message-box">
          ${escapeHtml(messageBody)}
        </div>
      ` : ''}

      <div class="rtl-block">
        <h3 class="rtl-headline">${escapeHtml(headlineAr)}</h3>
        <p class="rtl-lead">${escapeHtml(leadAr)}</p>
      </div>
    </div>
    <div class="footer">
      <p>La3ib Kuwait Sports Community • منصة تنظيم الرياضة في الكويت</p>
      <p>Need urgent assistance? Reply directly to this email or visit La3ib Help & Support.</p>
    </div>
  </div>
</body>
</html>`;
}

/**
 * Handles sending email notifications for support tickets via Zoho Mail.
 * Dormant by default (`SUPPORT_EMAIL_ENABLED !== 'true'`).
 */
export async function sendSupportEmail(payload: SupportEmailPayload): Promise<SupportEmailResult> {
  const { event, ticket, messageContent, senderName, isInternalNote } = payload;

  if (isInternalNote) {
    return {
      success: true,
      emailSent: false,
      code: 'INTERNAL_NOTE_SKIPPED',
      message: 'Internal note skipped from email notification.'
    };
  }

  // Disabled by default for launch (in-app only)
  if (process.env.SUPPORT_EMAIL_ENABLED !== 'true') {
    return {
      success: true,
      emailSent: false,
      code: 'SUPPORT_EMAIL_DISABLED',
      message: 'Support email notifications are disabled for launch (SUPPORT_EMAIL_ENABLED=false).'
    };
  }

  const transportConfig = buildZohoSmtpTransportConfig(process.env);
  if (!transportConfig.ok) {
    logger.warn('zoho_smtp_not_ready', {
      event,
      code: transportConfig.code,
      ticketNumber: ticket.ticketNumber
    });
    return {
      success: false,
      emailSent: false,
      code: transportConfig.code,
      message: 'Support email provider is not safely configured.'
    };
  }

  const fromEmail = validateSafeEmail(process.env.ZOHO_MAIL_FROM || process.env.ZOHO_MAIL_USER || 'info@la3ibkw.com');
  const supportInbox = validateSafeEmail(process.env.ZOHO_SUPPORT_INBOX || 'info@la3ibkw.com');
  const recipientUserEmail = validateSafeEmail(ticket.userEmail);

  if (!fromEmail || !supportInbox) {
    logger.error('zoho_smtp_invalid_sender_or_inbox', { event, ticketNumber: ticket.ticketNumber });
    return {
      success: false,
      emailSent: false,
      code: 'INVALID_SUPPORT_EMAIL_CONFIG',
      message: 'Support email sender or inbox address configuration is invalid.'
    };
  }

  const transporter = nodemailer.createTransport(transportConfig.config);
  const safeSubject = sanitizeEmailHeaderValue(ticket.subject, 160);
  const safeTicketNumber = sanitizeEmailHeaderValue(ticket.ticketNumber, 40);

  let userEmailSent = false;
  let supportInboxEmailSent = false;

  try {
    switch (event) {
      case 'ticket_created': {
        if (recipientUserEmail) {
          const userSubject = `[La3ib Support] Ticket Received: ${safeTicketNumber} - ${safeSubject}`;
          const userHtml = generateBilingualEmailHtml({
            headlineEn: 'We have received your support request',
            headlineAr: 'تم استلام طلب المساعدة الخاص بك بنجاح',
            leadEn: `Hello ${ticket.userName || 'Athlete'}, thank you for contacting La3ib Support. Our team has received your ticket and is reviewing your request. Our support team will respond as soon as possible.`,
            leadAr: `مرحباً ${ticket.userName || 'يا كابتن'}، شكراً لتواصلك مع دعم منصة لعّيب. لقد استلم فريقنا تذكرتك وجارٍ مراجعتها بعناية. سيقوم فريق الدعم بالرد في أقرب وقت ممكن.`,
            ticket,
            messageBody: ticket.description
          });

          await transporter.sendMail({
            from: `"La3ib Support | لاعب" <${fromEmail}>`,
            to: recipientUserEmail,
            subject: userSubject,
            html: userHtml
          });
          userEmailSent = true;
        }

        const adminSubject = `[New Support Ticket] ${safeTicketNumber} - ${safeSubject}`;
        const adminHtml = generateBilingualEmailHtml({
          headlineEn: `New Ticket Submitted by ${ticket.userName || 'Athlete'}`,
          headlineAr: `تذكرة دعم جديدة من اللاعب ${ticket.userName || 'لاعب'}`,
          leadEn: `A new ticket has been filed via ${ticket.origin === 'community_guidelines' ? 'Community Guidelines Violation Report' : 'Help & Support'}.`,
          leadAr: `تم تقديم تذكرة جديدة عبر ${ticket.origin === 'community_guidelines' ? 'بلاغ مخالفات إرشادات المجتمع' : 'المساعدة والدعم'}.`,
          ticket,
          messageBody: ticket.description
        });

        await transporter.sendMail({
          from: `"La3ib System" <${fromEmail}>`,
          to: supportInbox,
          ...(recipientUserEmail ? { replyTo: recipientUserEmail } : {}),
          subject: adminSubject,
          html: adminHtml
        });
        supportInboxEmailSent = true;
        break;
      }

      case 'support_reply': {
        if (!recipientUserEmail) {
          return {
            success: false,
            emailSent: false,
            code: 'MISSING_AUTHORITATIVE_RECIPIENT',
            message: 'No valid recipient email is stored on this ticket.'
          };
        }
        const userSubject = `[La3ib Support] Reply on Ticket ${safeTicketNumber}: ${safeSubject}`;
        const userHtml = generateBilingualEmailHtml({
          headlineEn: 'Support Staff has replied to your ticket',
          headlineAr: 'قام فريق الدعم بالرد على تذكرتك',
          leadEn: `Hello ${ticket.userName || 'Athlete'}, our support team has posted an update regarding ticket #${safeTicketNumber}.`,
          leadAr: `مرحباً ${ticket.userName || 'يا كابتن'}، أرسل فريق الدعم رداً بخصوص التذكرة #${safeTicketNumber}.`,
          ticket,
          messageBody: messageContent || 'Please open La3ib to review the full reply.'
        });

        await transporter.sendMail({
          from: `"La3ib Support | لاعب" <${fromEmail}>`,
          to: recipientUserEmail,
          subject: userSubject,
          html: userHtml
        });
        userEmailSent = true;
        break;
      }

      case 'user_reply': {
        const adminSubject = `[User Reply] ${safeTicketNumber} - ${safeSubject}`;
        const adminHtml = generateBilingualEmailHtml({
          headlineEn: `User Reply on Ticket ${safeTicketNumber}`,
          headlineAr: `رد جديد من المستخدم على التذكرة #${safeTicketNumber}`,
          leadEn: `${senderName || ticket.userName || 'Athlete'} has replied to their support ticket.`,
          leadAr: `قام ${senderName || ticket.userName || 'اللاعب'} بإضافة رد جديد على التذكرة.`,
          ticket,
          messageBody: messageContent || 'New user reply in ticket.'
        });

        await transporter.sendMail({
          from: `"La3ib Support Notifications" <${fromEmail}>`,
          to: supportInbox,
          ...(recipientUserEmail ? { replyTo: recipientUserEmail } : {}),
          subject: adminSubject,
          html: adminHtml
        });
        supportInboxEmailSent = true;
        break;
      }

      case 'ticket_resolved': {
        if (!recipientUserEmail) {
          return {
            success: false,
            emailSent: false,
            code: 'MISSING_AUTHORITATIVE_RECIPIENT',
            message: 'No valid recipient email is stored on this ticket.'
          };
        }
        const userSubject = `[La3ib Support] Ticket Resolved: ${safeTicketNumber}`;
        const userHtml = generateBilingualEmailHtml({
          headlineEn: 'Your support ticket has been resolved',
          headlineAr: 'تم تحديد تذكرتك كـ محلولة',
          leadEn: `Hello ${ticket.userName || 'Athlete'}, ticket #${safeTicketNumber} has been marked as Resolved. If your issue is not fully addressed, you can reopen it directly in the app or reply to this email.`,
          leadAr: `مرحباً ${ticket.userName || 'يا كابتن'}، تم حل تذكرتك #${safeTicketNumber}. إذا كنت لا تزال بحاجة للمساعدة، يمكنك إعادة فتح التذكرة من داخل التطبيق أو الرد مباشرة على هذه الرسالة.`,
          ticket
        });

        await transporter.sendMail({
          from: `"La3ib Support | لاعب" <${fromEmail}>`,
          to: recipientUserEmail,
          subject: userSubject,
          html: userHtml
        });
        userEmailSent = true;
        break;
      }
    }

    return {
      success: true,
      emailSent: userEmailSent || supportInboxEmailSent,
      userEmailSent,
      supportInboxEmailSent
    };
  } catch (err: any) {
    logger.error('zoho_smtp_dispatch_failed', {
      event,
      ticketNumber: safeTicketNumber,
      error: err
    });
    return {
      success: false,
      emailSent: false,
      code: 'SMTP_DISPATCH_FAILED',
      message: 'Support email dispatch failed.'
    };
  }
}
