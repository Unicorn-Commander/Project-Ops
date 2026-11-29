import { getTaskAssignedEmailTemplate } from './task-assigned.template';
import { getProjectStatusUpdateEmailTemplate } from './project-status-update.template';
import { getDocumentUploadEmailTemplate } from './document-upload.template';
import { getTaskReminderEmailTemplate } from './task-reminder.template';
import { getProjectAssignedEmailTemplate } from './project-assigned.template';
import {
  getInvitationEmailTemplate,
  getTestEmailTemplate,
} from './invitation.template';
import { getPasswordResetEmailTemplate } from './password-reset.template';

// PO-INJ-1a: user-influenced text must be HTML-escaped in email templates.
const MALICIOUS = '<script>alert(1)</script>';
// F1: every remaining live template must escape user fields (incl. hrefs).
const IMG = '<img src=x onerror=1>';

describe('PO-INJ-1a email template escaping', () => {
  describe('task-assigned template', () => {
    it('escapes every user field instead of injecting raw markup', () => {
      const html = getTaskAssignedEmailTemplate(
        MALICIOUS, // userName
        MALICIOUS, // taskTitle
        MALICIOUS, // projectNumber
        MALICIOUS, // projectTitle
        MALICIOUS, // assignedBy
        MALICIOUS, // dueDate
        'https://example.com/task?x=1&y=2', // taskUrl
        MALICIOUS, // firmName
      );
      expect(html).not.toContain('<script>alert(1)</script>');
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      // ampersand in the URL attribute is escaped too
      expect(html).toContain('x=1&amp;y=2');
    });
  });

  describe('project-status-update template', () => {
    it('escapes every user field instead of injecting raw markup', () => {
      const html = getProjectStatusUpdateEmailTemplate(
        MALICIOUS, // userName
        MALICIOUS, // projectNumber
        MALICIOUS, // projectName
        'PENDING', // oldStatus
        'IN_PROGRESS', // newStatus
        MALICIOUS, // updatedBy
        'https://example.com/project?x=1&y=2', // projectUrl
        MALICIOUS, // firmName
      );
      expect(html).not.toContain('<script>alert(1)</script>');
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(html).toContain('x=1&amp;y=2');
    });
  });

  // F1: the other five live templates must escape every user field and href.
  describe('document-upload template', () => {
    it('escapes user fields and the href', () => {
      const html = getDocumentUploadEmailTemplate(
        IMG,
        IMG,
        IMG,
        IMG,
        `https://example.com/d?x=${IMG}`,
        IMG,
      );
      expect(html).toContain('&lt;img');
      expect(html).not.toContain('<img src=x onerror=1>');
    });
  });

  describe('task-reminder template', () => {
    it('escapes user fields and the href', () => {
      const html = getTaskReminderEmailTemplate(
        IMG,
        IMG,
        IMG,
        IMG,
        `https://example.com/t?x=${IMG}`,
        IMG,
      );
      expect(html).toContain('&lt;img');
      expect(html).not.toContain('<img src=x onerror=1>');
    });
  });

  describe('project-assigned template', () => {
    it('escapes user fields and the href', () => {
      const html = getProjectAssignedEmailTemplate(
        IMG,
        IMG,
        IMG,
        IMG,
        `https://example.com/p?x=${IMG}`,
        IMG,
      );
      expect(html).toContain('&lt;img');
      expect(html).not.toContain('<img src=x onerror=1>');
    });
  });

  describe('invitation template', () => {
    it('escapes user fields and the href', () => {
      const html = getInvitationEmailTemplate(
        IMG,
        `https://example.com/i?x=${IMG}`,
        IMG,
      );
      expect(html).toContain('&lt;img');
      expect(html).not.toContain('<img src=x onerror=1>');
    });
    it('escapes the firm name in the test email', () => {
      const html = getTestEmailTemplate(IMG);
      expect(html).toContain('&lt;img');
      expect(html).not.toContain('<img src=x onerror=1>');
    });
  });

  describe('password-reset template', () => {
    it('escapes user fields and the href', () => {
      const html = getPasswordResetEmailTemplate(
        IMG,
        `https://example.com/r?x=${IMG}`,
        IMG,
      );
      expect(html).toContain('&lt;img');
      expect(html).not.toContain('<img src=x onerror=1>');
    });
  });
});
