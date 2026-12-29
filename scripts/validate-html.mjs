import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
if (scripts.length === 0) throw new Error('No inline JavaScript block found in index.html');

for (const [index, match] of scripts.entries()) {
  new Script(match[1], { filename: 'index.html:inline-script-' + (index + 1) });
}

const ids = [...html.matchAll(/\bid=["']([^"']+)["']/gi)].map((match) => match[1]);
const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
if (duplicates.length) throw new Error('Duplicate HTML IDs: ' + [...new Set(duplicates)].join(', '));

const requiredIds = ['chatMessages', 'chatHistoryList', 'chatInput', 'sendChatButton', 'dashboardStatus', 'dashboardProgressBar'];
for (const id of requiredIds) {
  if (!ids.includes(id)) throw new Error('Required interface element is missing: #' + id);
}

const requiredSafetyGuards = [
  ['Content tool session epoch', 'if(requestEpoch!==contentToolEpoch)return;'],
  ['Content tool active account guard', 'chatUserId!==requestUserId'],
  ['Latest chat stale-request guard', 'if(token!==chatLoadToken)return;if(!session)'],
  ['Chat send request token', 'if(requestToken!==chatSendToken)return;'],
  ['Initial auth event guard', 'authEventVersion===initialAuthVersion'],
];
for (const [label, snippet] of requiredSafetyGuards) {
  if (!html.includes(snippet)) throw new Error('Required safety guard is missing: ' + label);
}

console.log('Validated ' + scripts.length + ' inline script block(s), ' + ids.length + ' unique IDs, and required chat/dashboard elements.');
