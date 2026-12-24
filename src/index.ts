import { getConfig, getLastChecked, setLastChecked } from './config.js';
import { getEpisodesByFeedId, type Episode } from './podcastIndex.js';
import { transcribeWithRetry } from './lemonfox.js';
import { assertOpenAIAvailable, OpenAIUnavailableError, formatTranscript, summarize400, summarize2000, translateToJapanese } from './openai.js';
import { createEpisodeMarkdown, type CreatedMarkdown, type TranslatedContent } from './markdown.js';
import { buildEpisodeListHtml } from './email.js';
import pLimit from 'p-limit';

interface ProcessedEpisode {
  episode: Episode;
  markdown: CreatedMarkdown;
  podcastName: string;
  podcastIndexId: string;
}

async function processEpisode(episode: Episode, podcastName: string, sourceLanguage: string): Promise<CreatedMarkdown> {
  console.log(`Processing: ${episode.title}`);
  console.log(`Audio URL: ${episode.audioUrl}`);
  console.log(`Source language: ${sourceLanguage}`);

  // 1. 音声文字起こし
  console.log('Transcribing audio...');
  const rawTranscript = await transcribeWithRetry(episode.audioUrl, sourceLanguage);
  console.log(`Transcription complete: ${rawTranscript.length} characters`);

  // 2. テキスト整形（話者分離・セクション分け）- 元の言語で処理
  console.log('Formatting transcript...');
  const formatted = await formatTranscript(rawTranscript, { podcastName, title: episode.title }, sourceLanguage);
  // 整形で発言が省略されていないか、ログで確認できるようにする
  console.log(`Formatting complete: ${formatted.sections.length} sections, ${rawTranscript.length} -> ${formatted.fullText.length} characters`);

  // 3. サマリ生成 - 元の言語で処理
  console.log('Generating summaries...');
  const summary400Text = await summarize400(formatted.fullText, sourceLanguage);
  const summary2000Text = await summarize2000(formatted.fullText, sourceLanguage);
  console.log('Summaries complete');

  // 4. 翻訳（日本語以外の場合）
  let translated: TranslatedContent | undefined;
  if (sourceLanguage !== 'ja') {
    console.log('Translating to Japanese...');
    const [translatedSummary400, translatedSummary2000, translatedFullText] = await Promise.all([
      translateToJapanese(summary400Text, sourceLanguage),
      translateToJapanese(summary2000Text, sourceLanguage),
      translateToJapanese(formatted.fullText, sourceLanguage),
    ]);
    translated = {
      summary400: translatedSummary400,
      summary2000: translatedSummary2000,
      fullText: translatedFullText,
    };
    console.log('Translation complete');
  }

  // 5. Markdown作成
  console.log('Creating Markdown...');
  const markdown = createEpisodeMarkdown(episode, podcastName, formatted, summary400Text, summary2000Text, sourceLanguage, translated);
  console.log(`Markdown created: ${markdown.filePath}`);

  return markdown;
}

async function main(): Promise<void> {
  console.log('Starting podcast summarizer...');

  const config = getConfig();

  if (config.podcasts.length === 0) {
    console.log('No podcasts configured. Add podcasts to config/podcasts.json');
    return;
  }

  // 全ポッドキャストから新着エピソードを収集
  const allTasks: Array<{ episode: Episode; podcastName: string; podcastIndexId: string; language: string }> = [];

  for (const podcast of config.podcasts) {
    try {
      console.log(`\nChecking podcast: ${podcast.name} (id: ${podcast.podcastIndexId}, language: ${podcast.language})`);

      const lastChecked = getLastChecked(podcast.podcastIndexId);
      console.log(`Last checked: ${lastChecked?.toISOString() ?? 'never'}`);

      const episodes = await getEpisodesByFeedId(podcast.podcastIndexId, lastChecked);

      if (episodes.length === 0) {
        console.log('No new episodes');
        continue;
      }

      console.log(`Found ${episodes.length} new episode(s)`);

      for (const episode of episodes) {
        allTasks.push({ episode, podcastName: podcast.name, podcastIndexId: podcast.podcastIndexId, language: podcast.language });
      }
    } catch (e) {
      console.error(`Error checking podcast ${podcast.name}:`, e);
    }
  }

  if (allTasks.length === 0) {
    console.log('\nNo new episodes to process');
    return;
  }

  await assertOpenAIAvailable();

  console.log(`\nProcessing ${allTasks.length} episode(s) with concurrency limit of 5...`);

  // 5並列で処理
  // 途中で OpenAI API が使えなくなったら、残りのエピソードは文字起こしせずに打ち切る
  let openaiUnavailable = false;
  const limit = pLimit(5);
  const results = await Promise.all(
    allTasks.map((task) =>
      limit(async (): Promise<ProcessedEpisode | null> => {
        if (openaiUnavailable) {
          console.log(`Skip (OpenAI API unavailable): ${task.episode.title}`);
          return null;
        }
        try {
          const markdown = await processEpisode(task.episode, task.podcastName, task.language);
          return { episode: task.episode, markdown, podcastName: task.podcastName, podcastIndexId: task.podcastIndexId };
        } catch (e) {
          if (e instanceof OpenAIUnavailableError) {
            openaiUnavailable = true;
          }
          console.error(`Error processing episode ${task.episode.title}:`, e);
          return null;
        }
      })
    )
  );

  const processed = results.filter((r): r is ProcessedEpisode => r !== null);

  // 処理成功したエピソードのlastCheckedを更新（podcastIndexIdごとに最新のpubDateを設定）
  const latestByFeed = new Map<string, number>();
  for (const p of processed) {
    const current = latestByFeed.get(p.podcastIndexId) ?? 0;
    if (p.episode.pubDateMs > current) {
      latestByFeed.set(p.podcastIndexId, p.episode.pubDateMs);
    }
  }
  for (const [podcastIndexId, pubDateMs] of latestByFeed) {
    setLastChecked(podcastIndexId, new Date(pubDateMs));
  }

  if (processed.length > 0) {
    // 処理結果を出力（GitHub Actions で使用）
    console.log('\n=== Processed Episodes ===');
    for (const { episode, markdown } of processed) {
      console.log(`- ${markdown.title}`);
    }

    // GitHub Actions 用の出力（GITHUB_OUTPUT環境ファイルを使用）
    const githubOutput = process.env.GITHUB_OUTPUT;
    if (githubOutput) {
      const fs = await import('fs');
      const episodeList = buildEpisodeListHtml(processed.map((p) => p.markdown));
      fs.appendFileSync(githubOutput, `episodes<<EOF\n${episodeList}\nEOF\n`);
    }
  } else {
    console.log('\nNo new episodes processed');
  }

  const failedCount = allTasks.length - processed.length;
  if (failedCount > 0) {
    console.log(`\n${failedCount}/${allTasks.length} episode(s) failed`);
  }
  if (processed.length === 0) {
    // 全件失敗はAPIキー・クレジット・API仕様変更などの共通障害の可能性が高いので、ジョブを失敗させて気付けるようにする
    console.error('All episodes failed to process');
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('Fatal error:', e);
  process.exit(1);
});
