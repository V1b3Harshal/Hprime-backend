import * as dotenv from 'dotenv';
import * as path from 'path';

// Load environment variables first
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

import httpClient, { TMDB_API_URL } from '../utils/httpClient';
import { TMDB_API_KEY } from '../config/environment';

async function testSearch(title: string, mediaType: 'movie' | 'tv', region?: string) {
  const searchType = mediaType === 'tv' ? 'tv' : 'movie';
  const params: any = {
    api_key: TMDB_API_KEY,
    query: title,
  };
  if (region) {
    params.region = region;
  }

  console.log(`\n----------------------------------------`);
  console.log(`🔍 Searching: "${title}" (${mediaType}) | Region: ${region || 'None'}`);

  try {
    const res = await httpClient.get(`${TMDB_API_URL}/search/${searchType}`, { params });
    const results = res.data?.results || [];
    console.log(`Found ${results.length} results.`);
    if (results.length > 0) {
      const topMatch = results[0];
      const matchTitle = topMatch.title || topMatch.name;
      console.log(`✅ Top match: "${matchTitle}" (ID: ${topMatch.id}, Release: ${topMatch.release_date || topMatch.first_air_date})`);
      return topMatch.id;
    } else {
      console.log(`❌ No results found`);
      return null;
    }
  } catch (err: any) {
    console.error(`Error searching:`, err.message || err);
    return null;
  }
}

async function run() {
  const titlesToTest = [
    { title: 'Godari Gattupaina', type: 'movie' as const },
    { title: 'Tom Clancy\'s Jack Ryan: Ghost War', type: 'movie' as const },
    { title: 'Tom Clancy\'s Jack Ryan: Ghost War', type: 'tv' as const },
    { title: 'Kaalidas 2', type: 'movie' as const },
    { title: 'WWE Clash at the Castle', type: 'tv' as const }
  ];

  for (const t of titlesToTest) {
    // 1. Search exactly as scraped
    let res = await testSearch(t.title, t.type);

    // 2. If no result, try cleaning title (splitting by colon)
    if (!res && t.title.includes(':')) {
      const cleanTitle = t.title.split(':')[0].trim();
      console.log(`💡 Trying clean title (split on colon): "${cleanTitle}"`);
      res = await testSearch(cleanTitle, t.type);
      
      // Also try cross-type search
      if (!res) {
        const otherType = t.type === 'movie' ? 'tv' : 'movie';
        console.log(`💡 Trying cross-type search on clean title: "${cleanTitle}" as ${otherType}`);
        res = await testSearch(cleanTitle, otherType);
      }
    }

    // 3. Try cross-type search on original title
    if (!res) {
      const otherType = t.type === 'movie' ? 'tv' : 'movie';
      console.log(`💡 Trying cross-type search on original title: "${t.title}" as ${otherType}`);
      res = await testSearch(t.title, otherType);
    }

    // 4. Try cleaning title (removing general common patterns or sequels like " 2" or "3")
    if (!res && t.title.match(/\s\d+$/)) {
      const cleanTitle = t.title.replace(/\s\d+$/, '').trim();
      console.log(`💡 Trying clean title (remove number suffix): "${cleanTitle}"`);
      res = await testSearch(cleanTitle, t.type);
    }
  }
}

run();
