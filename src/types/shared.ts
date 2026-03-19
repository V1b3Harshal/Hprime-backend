/**
 * Shared Type Definitions
 * These types are synchronized to the frontend.
 * Put only universal DTOs here.
 */

// Example: User Profile
export interface UserProfile {
    id: string;
    email: string;
    username?: string;
    avatarUrl?: string;
    createdAt: string;
}

// Example: Movie Data
export interface Movie {
    id: string;
    title: string;
    overview: string;
    posterPath?: string;
    backdropPath?: string;
    releaseDate?: string;
    voteAverage?: number;
}
