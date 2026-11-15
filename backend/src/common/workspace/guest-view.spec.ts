import { redactForGuest, redactMcpResultForGuest } from './guest-view';

describe('redactForGuest (decision C: names, never addresses)', () => {
  const task = {
    id: 't1',
    title: 'Fictional task',
    estimatedHours: 3,
    fixedAmount: '900.00',
    billRate: '120.0000',
    metadata: {
      customFields: { stage: 'draft' },
      quote: { customer_ops_quote_id: 'q-1', number: 'Q-1' },
      nested: { customer_ops_line_id: 'l-1', keep: true },
    },
    createdBy: {
      id: 'u1',
      firstName: 'Fixture',
      lastName: 'Author',
      email: 'author@fixture.example',
      username: 'author@fixture.example',
      role: 'STAFF',
    },
    assignedTo: {
      id: 'u2',
      firstName: 'Fixture',
      lastName: 'Assignee',
      email: 'a@fixture.example',
    },
    project: {
      id: 'p1',
      title: 'Fictional project',
      clientName: 'Fictional client',
      clientEmail: 'client@fixture.example',
      clientPhone: '555-0100',
      billingAmount: '1000.00',
      budgetAmount: '5000.00',
      budgetSummary: { budgetHours: 10 },
      contact: {
        id: 'c1',
        firstName: 'Fixture',
        lastName: 'Contact',
        email: 'c@x.example',
        phone: '1',
      },
    },
    comments: [
      {
        id: 'k1',
        content: 'hello',
        user: { id: 'u1', name: 'Fixture Author', email: 'x@y.example' },
      },
    ],
  };

  it('drops every address, phone number and money field at any depth', () => {
    const out = redactForGuest(task);
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/@/);
    expect(text).not.toMatch(/555-0100/);
    for (const key of [
      'email',
      'clientEmail',
      'clientPhone',
      'phone',
      'username',
      'fixedAmount',
      'billRate',
      'billingAmount',
      'budgetAmount',
      'budgetSummary',
      'quote',
      'customer_ops_line_id',
    ]) {
      expect(text).not.toContain(`"${key}"`);
    }
  });

  it('keeps names, titles, roles and neutral fields', () => {
    const out: any = redactForGuest(task);
    expect(out.title).toBe('Fictional task');
    expect(out.estimatedHours).toBe(3);
    expect(out.createdBy).toEqual({
      id: 'u1',
      firstName: 'Fixture',
      lastName: 'Author',
      role: 'STAFF',
    });
    expect(out.project.contact).toEqual({ id: 'c1', firstName: 'Fixture', lastName: 'Contact' });
    expect(out.project.clientName).toBe('Fictional client');
    expect(out.metadata).toEqual({ customFields: { stage: 'draft' }, nested: { keep: true } });
    expect(out.comments[0].user).toEqual({ id: 'u1', name: 'Fixture Author' });
  });

  it('does not mutate its input and passes non-plain values through', () => {
    const when = new Date('2026-11-15T00:00:00Z');
    const input = { dueDate: when, email: 'x@y.example', list: [1, 'two', null] };
    const out = redactForGuest(input);
    expect(input.email).toBe('x@y.example');
    expect(out).toEqual({ dueDate: when, list: [1, 'two', null] });
    expect(redactForGuest(null)).toBeNull();
    expect(redactForGuest('plain')).toBe('plain');
  });

  it('redacts inside MCP JSON text blocks and leaves other blocks alone', () => {
    const result = {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ projects: [{ id: 'p1', clientEmail: 'c@x.example' }] }),
        },
        { type: 'text', text: 'not json' },
        { type: 'image', data: 'abc' },
      ],
    };
    const out = redactMcpResultForGuest(result);
    expect(JSON.parse(out.content[0].text)).toEqual({ projects: [{ id: 'p1' }] });
    expect(out.content[1]).toEqual({ type: 'text', text: 'not json' });
    expect(out.content[2]).toEqual({ type: 'image', data: 'abc' });
  });
});
