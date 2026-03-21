# Build stage
FROM node:22-alpine AS builder

WORKDIR /app

# Install dependencies
COPY package.json package-lock.json ./
RUN npm ci --legacy-peer-deps

# Copy source code and config
COPY tsconfig.json ./
COPY src ./src

# Build the TypeScript code
RUN npm run build

# Production stage
FROM node:22-alpine

WORKDIR /app

# Copy only production dependencies
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --legacy-peer-deps

# Copy compiled code from builder
COPY --from=builder /app/dist ./dist

# Set permissions for better security (optional but recommended)
RUN chown -R node:node /app
USER node

# Render/Koyeb will automatically map traffic to this port
ENV PORT=3000
EXPOSE $PORT

# Start the Fastify server
CMD ["npm", "start"]
