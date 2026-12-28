import * as p from '@clack/prompts';
import { type CollieLocale, detectLocale, getMessages } from '../i18n/messages.js';

export type MenuChoice = 'status' | 'save' | 'rewind';

export function shouldShowInteractiveMenu(argv: string[], isTty: boolean): boolean {
  return isTty && argv.length <= 2;
}

export async function promptMainMenu(
  locale: CollieLocale = detectLocale(),
): Promise<MenuChoice | null> {
  const msg = getMessages(locale);
  const picked = await p.select<MenuChoice>({
    message: msg.menuPrompt,
    options: [
      { value: 'status', label: msg.menuStatus, hint: 'collie status' },
      { value: 'save', label: msg.menuSave, hint: 'collie save' },
      { value: 'rewind', label: msg.menuRewind, hint: 'collie rewind' },
    ],
  });

  if (p.isCancel(picked)) {
    p.cancel(msg.menuCancelled);
    return null;
  }
  return picked;
}
