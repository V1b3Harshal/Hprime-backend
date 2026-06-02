import * as dotenv from 'dotenv'
import * as path from 'path'

// Load environment variables first
dotenv.config({ path: path.resolve(__dirname, '../../.env') })

import { streamingChartsService } from '../services/streamingChartsService'
import { connectToDatabase } from '../config/database'

async function run() {
    console.log("🚀 Starting manual streaming charts ingestion via Firecrawl...")
    try {
        await connectToDatabase()
        await streamingChartsService.ingestAllCharts()
        console.log("✅ Daily streaming charts ingestion complete!")
        process.exit(0)
    } catch (error) {
        console.error("❌ Ingestion failed:", error)
        process.exit(1)
    }
}

run()
