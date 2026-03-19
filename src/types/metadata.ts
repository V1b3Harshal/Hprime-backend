export interface Genre {
    id: number;
    name: string;
}

export interface Rating {
    imdb_rating?: number;
    trakt_rating?: number;
    votes: number;
}

export interface Cast {
    id: number;
    name: string;
    character: string;
    profile_path: string | null;
    order: number;
}

export interface Crew {
    id: number;
    name: string;
    job: string;
    department: string;
    profile_path: string | null;
}

export interface Credits {
    cast: Cast[];
    crew: Crew[];
}

export interface MovieMetadata {
    // CamelCase (Frontend compatible)
    id?: number;
    title?: string;
    posterPath?: string | null;
    backdropPath?: string | null;
    releaseDate?: string;
    voteAverage?: number;
    voteCount?: number;
    logoPath?: string | null;

    // Snake_case (Legacy/Backend internal)
    tmdb_id?: number;
    imdb_id?: string;
    type?: 'movie';
    overview: string;
    release_date: string;
    language: string;
    country: string;
    genres: Genre[] | string[]; // Allow both objects and strings
    rating: Rating;
    poster_path: string | undefined;
    backdrop_path: string | undefined;
    popularity: number;
    vote_average: number;
    vote_count: number;
    runtime: number | undefined;
    status: string | undefined;
    tagline: string | undefined;
    budget: number | undefined;
    revenue: number | undefined;
    credits?: {
        cast: (Cast & { profilePath?: string | null })[];
        crew: (Crew & { profilePath?: string | null })[];
    } | undefined;
}

export interface TVSeriesMetadata {
    // CamelCase (Frontend compatible)
    id?: number | undefined;
    name?: string | undefined;
    posterPath?: string | null | undefined;
    backdropPath?: string | null | undefined;
    firstAirDate?: string | undefined;
    lastAirDate?: string | undefined;
    voteAverage?: number | undefined;
    voteCount?: number | undefined;
    numberOfSeasons?: number | undefined;
    numberOfEpisodes?: number | undefined;
    logoPath?: string | null | undefined;
    credits?: Credits | undefined;
    createdBy?: { id: number; name: string; profilePath: string | null }[] | undefined;

    // Snake_case (Legacy/Backend internal)
    tmdb_id: number;
    imdb_id: string;
    title: string;
    type: 'tv';
    overview: string;
    first_air_date: string;
    last_air_date?: string | undefined;
    language: string;
    country: string;
    genres: Genre[] | string[];
    rating: Rating;
    poster_path: string | undefined;
    backdrop_path: string | undefined;
    popularity: number;
    vote_average: number;
    vote_count: number;
    number_of_seasons: number | undefined;
    number_of_episodes: number | undefined;
    status: string | undefined;
    origin_country: string[];
    episode_run_time?: number[] | undefined;
}

export interface SearchResults {
    page: number;
    results: MovieMetadata[] | TVSeriesMetadata[];
    total_results: number;
    total_pages: number;
}

export interface Episode {
    id: number;
    name: string;
    overview: string;
    voteAverage: number;
    voteCount: number;
    airDate: string;
    episodeNumber: number;
    seasonNumber: number;
    stillPath: string | null;
    runtime: number;
}

export interface SeasonDetails {
    id: number;
    name: string;
    overview: string;
    posterPath: string | null;
    seasonNumber: number;
    airDate: string;
    episodes: Episode[];
}
