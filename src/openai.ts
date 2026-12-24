import { getEnv } from './config.js';
import { Agent, fetch as undiciFetch } from 'undici';

const agent = new Agent({
  headersTimeout: 900000, // 15分
  bodyTimeout: 900000,    // 15分
  connectTimeout: 60000,  // 1分
});

const OPENAI_BASE_URL = 'https://api.openai.com/v1';
const OPENAI_MODEL = 'gpt-6-luna';

interface OpenAIOutputItem {
  // 'message' のほか、'reasoning' などの項目が含まれうる
  type: string;
  content?: Array<{ type: string; text?: string; refusal?: string }>;
}

interface OpenAIResponse {
  status: string;
  output: OpenAIOutputItem[];
  incomplete_details?: { reason?: string } | null;
  error?: { code: string; message: string } | null;
  usage?: { input_tokens: number; output_tokens: number } | null;
}

function extractText(data: OpenAIResponse): string {
  if (data.status === 'failed') {
    throw new Error(`OpenAI response failed: ${data.error?.code ?? 'unknown'} - ${data.error?.message ?? ''}`);
  }

  const contents = data.output.filter((item) => item.type === 'message').flatMap((item) => item.content ?? []);

  const refusal = contents.find((c) => c.type === 'refusal');
  if (refusal) {
    throw new Error(`OpenAI declined the request: ${refusal.refusal ?? ''}`);
  }

  const reason = data.incomplete_details?.reason;
  const text = contents
    .filter((c) => c.type === 'output_text')
    .map((c) => c.text ?? '')
    .join('');

  if (!text) {
    throw new Error(`OpenAI response contained no text (status: ${data.status}, reason: ${reason ?? 'none'})`);
  }

  if (data.status === 'incomplete') {
    console.log(`Warning: OpenAI response is incomplete (${reason ?? 'unknown'}, ${data.usage?.output_tokens ?? '?'} output tokens); output may be truncated`);
  }

  return text;
}

interface Section {
  title: string;
  content: string;
}

export interface FormattedTranscript {
  sections: Section[];
  fullText: string;
}

// 残高不足・認証エラーなど、どのエピソードでも失敗し、リトライしても直らないエラー
export class OpenAIUnavailableError extends Error {}

function isUnavailableResponse(status: number, body: string): boolean {
  // 残高不足や利用上限は、一時的なレート制限と同じ 429 で返るため、本文の type / code で区別する
  // 404 はモデルが存在しないか、利用権限がない場合に返る
  return [401, 403, 404].includes(status) || (status === 429 && /insufficient_quota|credit_balance_exhausted|spend_limit_exceeded/.test(body));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface JsonSchemaFormat {
  type: 'json_schema';
  name: string;
  strict: boolean;
  schema: Record<string, unknown>;
}

async function callOpenAI(systemPrompt: string, userMessage: string, maxTokens: number = 4096, format?: JsonSchemaFormat): Promise<string> {
  const apiKey = getEnv('OPENAI_KEY');

  // レート制限は 1 分単位なので、待ち時間の合計が 1 分を超えるようにする（2+4+8+16+32 秒）
  const maxAttempts = 6;
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await undiciFetch(`${OPENAI_BASE_URL}/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: OPENAI_MODEL,
          max_output_tokens: maxTokens,
          // 省略すると medium になり、推論トークンが課金され max_output_tokens も消費する。整形・要約・翻訳では不要
          reasoning: { effort: 'none' },
          store: false,
          instructions: systemPrompt,
          input: userMessage,
          ...(format ? { text: { format } } : {}),
        }),
        signal: AbortSignal.timeout(900000), // 15分タイムアウト
        dispatcher: agent,
      });

      if (response.ok) {
        return extractText((await response.json()) as OpenAIResponse);
      }

      const body = await response.text();
      const message = `OpenAI API error: ${response.status} - ${body}`;
      throw isUnavailableResponse(response.status, body) ? new OpenAIUnavailableError(message) : new Error(message);
    } catch (e) {
      if (e instanceof OpenAIUnavailableError) {
        throw e;
      }
      lastError = e as Error;
      console.log(`OpenAI API attempt ${attempt} failed: ${lastError.message}`);
      if (lastError.cause) {
        console.log(`Error cause:`, lastError.cause);
      }
    }

    if (attempt < maxAttempts) {
      const waitTime = Math.pow(2, attempt) * 1000;
      console.log(`Waiting ${waitTime}ms before retry...`);
      await sleep(waitTime);
    }
  }

  throw lastError || new Error('OpenAI API call failed after all retries');
}

// 文字起こし（Lemonfox）は有料なので、始める前に OpenAI API が使えることを最小のリクエストで確認する
export async function assertOpenAIAvailable(): Promise<void> {
  console.log('Checking OpenAI API availability...');
  await callOpenAI('Reply with "OK" only.', 'OK', 256);
}

// 整形結果が必ず JSON として読めるように、出力形式を API 側で強制する
const SECTIONS_FORMAT: JsonSchemaFormat = {
  type: 'json_schema',
  name: 'formatted_transcript',
  strict: true,
  schema: {
    type: 'object',
    properties: {
      sections: {
        type: 'array',
        items: {
          type: 'object',
          properties: { title: { type: 'string' }, content: { type: 'string' } },
          required: ['title', 'content'],
          additionalProperties: false,
        },
      },
    },
    required: ['sections'],
    additionalProperties: false,
  },
};

const FORMAT_CHUNK_THRESHOLD = 12000;

function emphasizeSpeakers(content: string): string {
  // 話者パターン: 行頭または改行後の「名前:」を太字に変換
  // 例: "ホスト:" → "**ホスト:**", "田中:" → "**田中:**"
  return content.replace(/(^|\n)([^:\n]+):/g, '$1**$2:**');
}

function findSentenceBoundary(text: string, targetPosition: number): number {
  for (let i = targetPosition; i < Math.min(text.length, targetPosition + 500); i++) {
    if (text[i] === '。' || text[i] === '.' || text[i] === '\n') {
      return i + 1;
    }
  }
  return targetPosition;
}

export interface EpisodeContext {
  podcastName: string;
  title: string;
}

function buildFormatSystemPrompt(context: EpisodeContext, partInfo: string = '', language: string = 'ja'): string {
  if (language === 'ja') {
    return `あなたはPodcastの文字起こしを整形するアシスタントです。
${partInfo}
番組名: ${context.podcastName}
エピソード名: ${context.title}

最も重要なルール: これは要約ではなく、全文の書き起こしです。
- すべての発言を、元の順序のまま残してください。発言、具体例、数字、エピソードを省略したり、短くまとめたり、言い換えたりしないでください
- 削ってよいのは、「えー」「あの」などのフィラー、言い直し、意味のない繰り返しだけです

以下のタスクを実行してください:

1. **話者分離**: 発言者を識別し、各発言の前に話者ラベルを付けてください
   - 会話の中で話者の実名が明確に言及されている場合のみ、その名前を使用
   - 名前が特定できない場合は役割で表記:
     - メインの進行役: 「ホスト:」
     - ゲスト1人の場合: 「ゲスト:」
     - ゲスト複数の場合: 「ゲストA:」「ゲストB:」
   - 重要: 名前を推測や創作しないでください。確実に特定できる場合のみ実名を使用

2. **セクション分け**: 話題の変わり目でセクションを区切り、各セクションにタイトルを付けてください
   - この部分を3〜6個程度のセクションに分割
   - セクションタイトルは内容を端的に表す日本語で

3. **整形**: 読みやすい日本語の文章に整形してください
   - 必ず適切な位置に句点（。）と読点（、）を追加
   - 文の終わりには必ず句点を付ける
   - 長い文は適切に区切り、読点を入れる
   - 段落の区切りで改行を追加

4. **固有名詞の修正**: 音声認識の誤りを直してください
   - 番組名・エピソード名にある人名、会社名、用語が、似た音の別の表記になっている場合は、番組名・エピソード名の表記に直す
   - 同じものを指す表記は統一する
   - 確信が持てない場合は、元の表記のまま残す

以下のJSON形式で出力してください（他の文章は不要）:
{
  "sections": [
    {
      "title": "セクションタイトル",
      "content": "ホスト: 発言内容...\\n\\nゲスト: 発言内容..."
    }
  ]
}`;
  }

  // 英語などその他の言語
  return `You are an assistant that formats podcast transcriptions.
${partInfo}
Podcast: ${context.podcastName}
Episode: ${context.title}

Most important rule: this is a full transcript, not a summary.
- Keep every statement in its original order. Do not omit, condense, or paraphrase statements, examples, numbers, or anecdotes
- You may remove only filler words (such as "um" and "uh"), false starts, and meaningless repetition

Please perform the following tasks:

1. **Speaker Separation**: Identify speakers and add speaker labels before each statement
   - Use real names only if clearly mentioned in the conversation
   - If names cannot be identified, use role labels:
     - Main host: "Host:"
     - Single guest: "Guest:"
     - Multiple guests: "Guest A:", "Guest B:"
   - Important: Do not guess or invent names. Only use real names if clearly identified

2. **Section Division**: Divide the content at topic changes and add a title to each section
   - Divide into approximately 3-6 sections
   - Section titles should concisely represent the content

3. **Formatting**: Format into readable text
   - Add appropriate punctuation
   - Break long sentences appropriately
   - Add line breaks at paragraph breaks

4. **Proper Noun Correction**: Fix speech recognition errors
   - If a person, company, or term in the podcast or episode name appears as a similar-sounding variant, use the spelling in the podcast or episode name
   - Use one consistent spelling for the same thing
   - If you are not sure, keep the original wording

Output in the following JSON format only (no additional text):
{
  "sections": [
    {
      "title": "Section Title",
      "content": "Host: Statement...\\n\\nGuest: Statement..."
    }
  ]
}`;
}

function parseFormatResult(result: string): { sections: Section[] } {
  try {
    const jsonMatch = result.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('JSON not found in response');
    }
    return JSON.parse(jsonMatch[0]) as { sections: Section[] };
  } catch (e) {
    console.log(`JSON parse error: ${(e as Error).message}`);
    return { sections: [{ title: '（整形エラー）', content: result }] };
  }
}

function splitTextIntoChunks(text: string): string[] {
  if (text.length <= FORMAT_CHUNK_THRESHOLD) {
    return [text];
  }

  const chunks: string[] = [];
  const numChunks = Math.ceil(text.length / FORMAT_CHUNK_THRESHOLD);
  const chunkSize = Math.ceil(text.length / numChunks);

  console.log(`Splitting ${text.length} chars into ${numChunks} chunks (target size: ${chunkSize})`);

  let currentPos = 0;
  for (let i = 0; i < numChunks; i++) {
    const endTarget = currentPos + chunkSize;
    const end = i === numChunks - 1 ? text.length : findSentenceBoundary(text, endTarget);

    chunks.push(text.slice(currentPos, end));
    console.log(`Chunk ${i + 1}: ${currentPos}-${end} (${end - currentPos} chars)`);
    currentPos = end;
  }

  return chunks;
}

export async function formatTranscript(rawText: string, context: EpisodeContext, language: string = 'ja'): Promise<FormattedTranscript> {
  const chunks = splitTextIntoChunks(rawText);

  if (chunks.length === 1) {
    console.log(`Processing as single chunk (${rawText.length} chars)`);
    const result = await callOpenAI(buildFormatSystemPrompt(context, '', language), rawText, 16384, SECTIONS_FORMAT);
    const parsed = parseFormatResult(result);
    const fullText = parsed.sections.map((s) => `## ${s.title}\n\n${emphasizeSpeakers(s.content)}`).join('\n\n---\n\n');
    return { sections: parsed.sections, fullText };
  }

  console.log(`Processing ${chunks.length} chunks in parallel...`);

  const partInfoTemplate = language === 'ja'
    ? (i: number, total: number) => `これはPodcastの${i}/${total}パート目です。`
    : (i: number, total: number) => `This is part ${i}/${total} of the podcast.`;

  const results = await Promise.all(
    chunks.map((chunk, i) => {
      const partInfo = partInfoTemplate(i + 1, chunks.length);
      return callOpenAI(buildFormatSystemPrompt(context, partInfo, language), chunk, 16384, SECTIONS_FORMAT);
    })
  );

  const allSections: Section[] = [];
  for (let i = 0; i < results.length; i++) {
    const parsed = parseFormatResult(results[i]);
    console.log(`Chunk ${i + 1}: ${parsed.sections.length} sections`);
    allSections.push(...parsed.sections);
  }

  const fullText = allSections.map((s) => `## ${s.title}\n\n${emphasizeSpeakers(s.content)}`).join('\n\n---\n\n');

  console.log(`Combined: ${allSections.length} sections total`);

  return { sections: allSections, fullText };
}

async function summarize(text: string, maxChars: number, language: string = 'ja'): Promise<string> {
  const systemPrompt = language === 'ja'
    ? `あなたはPodcastの内容を要約するアシスタントです。

ルール:
- ${maxChars}文字程度で要約してください
- 主要なトピックと結論を含める
- 話者の名前が分かる場合は「〇〇さんは〜と述べた」のように言及してもよい
- 箇条書きは使わず、自然な文章で書く
- 追加の説明や前置きは不要。要約のみを出力`
    : `You are an assistant that summarizes podcast content.

Rules:
- Summarize in approximately ${maxChars} characters
- Include main topics and conclusions
- You may mention speaker names if known (e.g., "John said...")
- Write in natural prose, not bullet points
- Output only the summary, no additional explanations or preface`;

  const userMessage = language === 'ja'
    ? `以下のPodcastの内容を要約してください:\n\n${text}`
    : `Please summarize the following podcast content:\n\n${text}`;

  return callOpenAI(systemPrompt, userMessage, Math.ceil(maxChars * 1.5));
}

export async function summarize400(text: string, language: string = 'ja'): Promise<string> {
  return summarize(text, 400, language);
}

export async function summarize2000(text: string, language: string = 'ja'): Promise<string> {
  return summarize(text, 2000, language);
}

export async function translateToJapanese(text: string, sourceLanguage: string): Promise<string> {
  if (sourceLanguage === 'ja') {
    return text;
  }

  const systemPrompt = `あなたは優秀な翻訳者です。与えられたテキストを日本語に翻訳してください。

ルール:
- 自然な日本語に翻訳する
- 技術用語は一般的な日本語訳を使用し、必要に応じて原語を括弧内に併記
- 話者ラベル（例: "Host:", "Guest:"）は日本語に翻訳（「ホスト:」「ゲスト:」など）
- Markdown形式（見出し、太字など）はそのまま維持
- 追加の説明や前置きは不要。翻訳のみを出力`;

  // テキストが長い場合は分割して処理
  const CHUNK_SIZE = 10000;
  if (text.length <= CHUNK_SIZE) {
    return callOpenAI(systemPrompt, text, 16384);
  }

  // 長いテキストはチャンクに分割
  const chunks = splitTextForTranslation(text, CHUNK_SIZE);
  console.log(`Translating ${chunks.length} chunks...`);

  const translatedChunks = await Promise.all(
    chunks.map((chunk, i) => {
      console.log(`Translating chunk ${i + 1}/${chunks.length}...`);
      return callOpenAI(systemPrompt, chunk, 16384);
    })
  );

  return translatedChunks.join('\n\n');
}

function splitTextForTranslation(text: string, targetSize: number): string[] {
  const chunks: string[] = [];
  const lines = text.split('\n');
  let currentChunk = '';

  for (const line of lines) {
    if (currentChunk.length + line.length + 1 > targetSize && currentChunk.length > 0) {
      chunks.push(currentChunk);
      currentChunk = '';
    }
    currentChunk += (currentChunk ? '\n' : '') + line;
  }

  if (currentChunk) {
    chunks.push(currentChunk);
  }

  return chunks;
}
