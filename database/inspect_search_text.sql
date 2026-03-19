
SELECT column_name, data_type, generation_expression 
FROM information_schema.columns 
WHERE table_name = 'content_movies' AND column_name = 'search_text';
