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

const requiredIds = ['chatMessages', 'chatHistoryList', 'chatInput', 'sendChatButton', 'dashboardStatus', 'dashboardProgressBar', 'imagePrompt', 'imageMode', 'imageAspect', 'imageStyle', 'imageQuality', 'imageReference', 'generateImageButton', 'imageGeneratorStatus', 'imageResult', 'repurposeSource', 'repurposeTikTok', 'repurposeFacebook', 'repurposeYouTube', 'repurposeInstagram', 'repurposeTone', 'repurposeLanguage', 'repurposeResult'];
for (const id of requiredIds) {
  if (!ids.includes(id)) throw new Error('Required interface element is missing: #' + id);
}

const labels = [...html.matchAll(/<label\b([^>]*)>/gi)];
for (const [index, match] of labels.entries()) {
  const target = match[1].match(/\bfor=["']([^"']+)["']/i)?.[1];
  if (!target || !ids.includes(target)) {
    throw new Error('Label ' + (index + 1) + ' is missing a valid associated control.');
  }
}

const divTags = [...html.matchAll(/<div\b([^>]*)>/gi)];
for (const id of ['captionResult', 'ideasResult', 'scriptResult', 'hashResult', 'translateResult', 'imageResult', 'repurposeResult']) {
  const resultElement = divTags.find((match) => new RegExp('\\bid=["\\x27]' + id + '["\\x27]').test(match[1]));
  if (!resultElement || !/\baria-live=["']polite["']/.test(resultElement[1])) {
    throw new Error('Generated result #' + id + ' must announce updates to assistive technology.');
  }
}

const imageGeneratorGuards = [
  ['Image reference size guard', 'file.size>8*1024*1024'],
  ['Image reference MIME allowlist', "!['image/png','image/jpeg','image/webp'].includes(file.type)"],
  ['Image generation remains disabled pending cost approval', 'id="generateImageButton" type="button" disabled'],
];
for (const [label, snippet] of imageGeneratorGuards) {
  if (!html.includes(snippet)) throw new Error('Image Generator guard is missing: ' + label);
}
const requiredSafetyGuards = [
  ['Content tool session epoch', 'if(requestEpoch!==contentToolEpoch)return;'],
  ['Content tool active account guard', 'chatUserId!==requestUserId'],
  ['Latest chat stale-request guard', 'if(token!==chatLoadToken)return;if(!session)'],
  ['Chat send request token', 'if(requestToken!==chatSendToken)return;'],
  ['Initial auth event guard', 'authEventVersion===initialAuthVersion'],
  ['AI request timeout helper', 'async function fetchWithTimeout(url,options,timeoutMs=90000)'],
  ['Caption empty-input guard', "if(!topic){alert('Enter a topic first.')"],
  ['Ideas empty-input guard', "if(!niche){alert('Enter your content niche first.')"],
  ['Script empty-input guard', "if(!topic){alert('Enter a video topic first.')"],
  ['Hashtag empty-input guard', "if(!topic){alert('Enter a content topic first.')"],
  ['Repurposer platform validation', "if(!platforms.length){alert('Select at least one platform.')"],
  ['Repurposer feature routing', "generateContentTool('repurpose',prompt,'repurposeResult',button)"],
];
for (const [label, snippet] of requiredSafetyGuards) {
  if (!html.includes(snippet)) throw new Error('Required safety guard is missing: ' + label);
}

console.log('Validated ' + scripts.length + ' inline script block(s), ' + ids.length + ' unique IDs, and required chat/dashboard elements.');
