import { getTaskAssignedEmailTemplate } from './task-assigned.template';
import { getProjectStatusUpdateEmailTemplate } from './project-status-update.template';

// PO-INJ-1a: user-influenced text must be HTML-escaped in email templates.
const MALICIOUS = '<script>alert(1)</script>';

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
});
