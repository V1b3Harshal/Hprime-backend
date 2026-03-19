export interface TmdbGenre {
  id: number;
  name: string;
}

export interface ProductionCountry {
  iso_3166_1: string;
  name: string;
}

export interface TmdbCast {
  id: number;
  name: string;
  character: string;
  profile_path: string | null;
  order: number;
}

export interface TmdbCrew {
  id: number;
  name: string;
  job: string;
  department: string;
  profile_path: string | null;
}

export interface TmdbCredits {
  cast: TmdbCast[];
  crew: TmdbCrew[];
}

export interface TmdbMovieResponse {
  id: number;
  imdb_id?: string;
  title: string;
  overview: string;
  release_date: string;
  original_language: string;
  genre_ids?: number[];
  genres?: TmdbGenre[];
  production_countries?: ProductionCountry[];
  vote_average: number;
  vote_count: number;
  poster_path?: string;
  backdrop_path?: string;
  popularity: number;
  runtime?: number;
  status?: string;
  tagline?: string;
  budget?: number;
  revenue?: number;
  adult?: boolean;
  video?: boolean;
  credits?: TmdbCredits;
}

export interface TmdbTVResponse {
  id: number;
  imdb_id?: string;
  name: string;
  overview: string;
  first_air_date: string;
  last_air_date?: string;
  original_language: string;
  genre_ids?: number[];
  genres?: TmdbGenre[];
  production_countries?: ProductionCountry[];
  vote_average: number;
  vote_count: number;
  poster_path?: string;
  backdrop_path?: string;
  popularity: number;
  number_of_seasons?: number;
  number_of_episodes?: number;
  episode_run_time?: number[];
  status?: string;
  type?: string;
  origin_country?: string[];
  credits?: TmdbCredits;
  created_by?: {
    id: number;
    credit_id: string;
    name: string;
    gender: number;
    profile_path: string | null;
  }[];
}

export type TmdbTvResponse = TmdbTVResponse;

export interface TmdbSearchResponse {
  page: number;
  results: (TmdbMovieResponse | TmdbTVResponse)[];
  total_results: number;
  total_pages: number;
  credits?: TmdbCredits;
}

export interface TmdbEpisode {
  air_date: string;
  episode_number: number;
  id: number;
  name: string;
  overview: string;
  production_code: string;
  runtime: number;
  season_number: number;
  show_id: number;
  still_path: string | null;
  vote_average: number;
  vote_count: number;
  crew: TmdbCrew[];
  guest_stars: TmdbCast[];
}

export interface TmdbSeasonDetails {
  _id: string;
  air_date: string;
  episodes: TmdbEpisode[];
  name: string;
  overview: string;
  id: number;
  poster_path: string | null;
  season_number: number;
}