import { describe, it, expect } from 'vitest';

import type { MailboxRole } from '../../../src/constants/states';
import { i18n, setLocaleMessages } from '../../../src/i18n';
import {
  DEFAULT_FOLDER_COLOR,
  folderBadgeCount,
  folderCompare,
  folderDisplayName,
  folderPresentation,
  folderSortKey,
  isMainFolder,
} from '../../../src/utils/folder-presentation';

describe('folderDisplayName', () => {
  it('keeps English server names except recognized spam and trash names', () => {
    expect(folderDisplayName({ role: 'archive', name: 'Archives' })).toBe('Archives');
    expect(folderDisplayName({ role: 'archive', name: 'Archive' })).toBe('Archive');
    expect(folderDisplayName({ role: 'sent', name: 'Sent Items' })).toBe('Sent Items');
    expect(folderDisplayName({ role: 'junk', name: 'Junk Mail' })).toBe('Spam');
    expect(folderDisplayName({ role: 'trash', name: 'Deleted Items' })).toBe('Trash');
    expect(folderDisplayName({ role: null, name: 'Deleted Items' })).toBe('Deleted Items');
  });

  it('keeps server names in regional English locales', () => {
    setLocaleMessages('en-GB', { folderNames: { archive: 'Archive' } });
    i18n.global.locale.value = 'en-GB';
    try {
      expect(folderDisplayName({ role: 'archive', name: 'Archives' })).toBe('Archives');
    } finally {
      i18n.global.locale.value = 'en';
    }
  });

  it('localizes only default names that match the folder role', () => {
    setLocaleMessages('de', { folderNames: { trash: 'Papierkorb', spam: 'Spam', sent: 'Gesendet', archive: 'Archiv' } });
    i18n.global.locale.value = 'de';
    try {
      expect(folderDisplayName({ role: 'trash', name: 'Deleted Items' })).toBe('Papierkorb');
      expect(folderDisplayName({ role: 'junk', name: 'JUNK MAIL' })).toBe('Spam');
      expect(folderDisplayName({ role: 'sent', name: 'Sent Items' })).toBe('Gesendet');
      expect(folderDisplayName({ role: 'archive', name: 'Archives' })).toBe('Archiv');
      expect(folderDisplayName({ role: null, name: 'Trash' })).toBe('Trash');
      expect(folderDisplayName({ role: 'trash', name: 'Archive' })).toBe('Archive');
      expect(folderDisplayName({ role: 'trash', name: 'Project Trash' })).toBe('Project Trash');
    } finally {
      i18n.global.locale.value = 'en';
    }
  });

  it('uses server names and the requested spam and trash labels when translations are missing', () => {
    setLocaleMessages('fr', {});
    i18n.global.locale.value = 'fr';
    try {
      expect(folderDisplayName({ role: 'archive', name: 'Archives' })).toBe('Archives');
      expect(folderDisplayName({ role: 'junk', name: 'Junk Mail' })).toBe('Spam');
      expect(folderDisplayName({ role: 'trash', name: 'Deleted Items' })).toBe('Trash');
    } finally {
      i18n.global.locale.value = 'en';
    }
  });

  it('uses the stored name for an unrecognized server role', () => {
    expect(folderDisplayName({ role: 'constructor' as MailboxRole, name: 'Trash' })).toBe('Trash');
  });
});

describe('folderBadgeCount', () => {
  it('badges unread mail for ordinary folders', () => {
    expect(folderBadgeCount({ role: 'inbox', unread_emails: 3, total_emails: 40 })).toBe(3);
    expect(folderBadgeCount({ role: null, unread_emails: '2', total_emails: 9 })).toBe(2);
    expect(folderBadgeCount({ role: 'sent', unread_emails: null, total_emails: 9 })).toBe(0);
  });

  it('badges every pending send for Scheduled, whose mail is created $seen', () => {
    expect(folderBadgeCount({ role: 'scheduled', unread_emails: 0, total_emails: 1 })).toBe(1);
    expect(folderBadgeCount({ role: 'scheduled', unread_emails: 0, total_emails: '4' })).toBe(4);
    expect(folderBadgeCount({ role: 'scheduled', unread_emails: 0, total_emails: null })).toBe(0);
  });
});

describe('folderPresentation', () => {
  it('returns the role icon and accent for a JMAP role', () => {
    const inbox = folderPresentation({ role: 'inbox', name: 'Inbox' });
    const trash = folderPresentation({ role: 'trash', name: 'Trash' });
    expect(inbox.icon).toMatch(/<svg/);
    expect(inbox.color).toBe('#1a73e8');
    expect(trash.color).toBe('#5f6368');
  });

  it('gives the scheduled role its own icon and accent', () => {
    const scheduled = folderPresentation({ role: 'scheduled', name: 'Scheduled' });
    expect(scheduled.icon).toMatch(/<svg/);
    expect(scheduled.color).toBe('#0e7490');
  });

  it('falls back to the named-folder map for non-role folders', () => {
    const newsletters = folderPresentation({ role: null, name: 'Newsletters' });
    const feeds = folderPresentation({ role: null, name: 'Feeds' });
    expect(newsletters.color).toBe('#7378a6');
    expect(feeds.color).toBe('#f97316');
  });

  it('returns the default folder colour for plain user folders', () => {
    expect(folderPresentation({ role: null, name: 'Project A' }).color)
      .toBe(DEFAULT_FOLDER_COLOR);
  });
});

describe('folderSortKey', () => {
  it('orders inbox first, drafts/sent/archive next, junk and trash last among role folders', () => {
    expect(folderSortKey({ role: 'inbox' })).toBeLessThan(folderSortKey({ role: 'drafts' }));
    expect(folderSortKey({ role: 'drafts' })).toBeLessThan(folderSortKey({ role: 'scheduled' }));
    expect(folderSortKey({ role: 'scheduled' })).toBeLessThan(folderSortKey({ role: 'sent' }));
    expect(folderSortKey({ role: 'sent' })).toBeLessThan(folderSortKey({ role: 'archive' }));
    expect(folderSortKey({ role: 'archive' })).toBeLessThan(folderSortKey({ role: 'junk' }));
    expect(folderSortKey({ role: 'junk' })).toBeLessThan(folderSortKey({ role: 'trash' }));
  });

  it('puts non-role folders after every role folder', () => {
    const userFolderKey = folderSortKey({ role: null });
    expect(userFolderKey).toBeGreaterThan(folderSortKey({ role: 'trash' }));
  });
});

describe('folderCompare', () => {
  it('floats starred folders above unstarred peers', () => {
    const rows = [
      { role: null, name: 'Alpha', is_starred: 0 as const },
      { role: null, name: 'Zulu', is_starred: 1 as const },
      { role: null, name: 'Mike', is_starred: 0 as const },
    ];
    rows.sort(folderCompare);
    expect(rows.map((r) => r.name)).toEqual(['Zulu', 'Alpha', 'Mike']);
  });

  it('sorts starred folders amongst themselves by the normal name order', () => {
    const rows = [
      { role: null, name: 'Zulu', is_starred: 1 as const },
      { role: null, name: 'Alpha', is_starred: 1 as const },
    ];
    rows.sort(folderCompare);
    expect(rows.map((r) => r.name)).toEqual(['Alpha', 'Zulu']);
  });

  it('never lets a star outrank role ordering', () => {
    const rows = [
      { role: null, name: 'Starred user folder', is_starred: 1 as const },
      { role: 'inbox' as const, name: 'Inbox', is_starred: 0 as const },
    ];
    rows.sort(folderCompare);
    expect(rows[0].name).toBe('Inbox');
  });

  it('treats a missing is_starred as unstarred', () => {
    const rows = [
      { role: null, name: 'Legacy' },
      { role: null, name: 'Pinned', is_starred: 1 as const },
    ];
    rows.sort(folderCompare);
    expect(rows[0].name).toBe('Pinned');
  });
});

describe('isMainFolder', () => {
  it('is true for any role with a known icon', () => {
    expect(isMainFolder({ role: 'inbox' })).toBe(true);
    expect(isMainFolder({ role: 'sent' })).toBe(true);
    expect(isMainFolder({ role: 'drafts' })).toBe(true);
    expect(isMainFolder({ role: 'scheduled' })).toBe(true);
    expect(isMainFolder({ role: 'archive' })).toBe(true);
    expect(isMainFolder({ role: 'trash' })).toBe(true);
    expect(isMainFolder({ role: 'junk' })).toBe(true);
  });

  it('is false for null roles and roles without a dedicated icon', () => {
    expect(isMainFolder({ role: null })).toBe(false);
    expect(isMainFolder({ role: 'flagged' })).toBe(false);
    expect(isMainFolder({ role: 'all' })).toBe(false);
  });
});
