import dotenv from 'dotenv';
import path from 'path';

// Load .env from project root
dotenv.config({ path: path.join(__dirname, '../.env') });

const WORKER_URL = "https://smart-search.v1b3-search.workers.dev"; // Updated URL from deployment if needed, or default
const TMDB_API_KEY = process.env.TMDB_API_KEY;

if (!TMDB_API_KEY) {
    console.error("❌ Missing TMDB_API_KEY in .env");
    process.exit(1);
}

// Helper to sanitize text for embedding
const prepareText = (movie: any) => {
    // We want a rich "Vibe" text: "Title. Overview. Genres."
    const genres = movie.genre_ids ? movie.genre_ids.join(", ") : "";
    // Ideally map IDs to names, but raw IDs or just Overview is fine for V1
    const text = `${movie.title}. ${movie.overview}. Genres: ${genres}`;
    return text.replace(/\n/g, ' ').trim();
};

async function insertIntoVectorize(movie: any) {
    const text = prepareText(movie);

    // Metadata to store in Vectorize (returned on search)
    const metadata = {
        title: movie.title,
        id: movie.id,
        year: movie.release_date?.split('-')[0] || "Unknown",
        media_type: 'movie',
        poster_path: movie.poster_path
    };

    try {
        const resp = await fetch(WORKER_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                mode: 'vector_insert', // Calls our new Worker logic
                id: movie.id,
                text: text,
                metadata: metadata
            })
        });

        if (!resp.ok) {
            const err = await resp.text();
            throw new Error(`Worker Error: ${err}`);
        }

        const data = await resp.json() as any;
        if (data.success) {
            console.log(`✅ Indexed: ${movie.title}`);
        } else {
            console.warn(`⚠️ Failed: ${movie.title}`, data);
        }

    } catch (error: any) {
        console.error(`❌ Error indexing ${movie.title}:`, error.message);
    }
}

async function startSeeding() {
    console.log(`🚀 Starting Vector Seed for: ${WORKER_URL}`);
    console.log(`🔑 Using TMDB Key: ${TMDB_API_KEY!.substring(0, 5)}...`);

    try {
        // Fetch Popular Movies
        const url = `https://api.themoviedb.org/3/movie/popular?api_key=${TMDB_API_KEY}&language=en-US&page=1`;

        // Use a 10s timeout signal
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);

        const resp = await fetch(url, { signal: controller.signal });
        clearTimeout(timeout);

        if (!resp.ok) throw new Error(`TMDB Error: ${resp.status} ${resp.statusText}`);
        const data = await resp.json() as any;

        const movies = data.results || [];
        console.log(`📦 Found ${movies.length} movies to index...`);

        // Process in serial to be gentle (or parallel in chunks)
        for (const movie of movies) {
            if (!movie.overview) continue; // Skip empty movies
            await insertIntoVectorize(movie);
            // Tiny delay to avoid hitting Worker rate limits aggressively
            await new Promise(r => setTimeout(r, 200));
        }

        console.log("✨ Seeding Complete!");

    } catch (error) {
        console.error("Create Script Error:", error);
    }
}

startSeeding();
