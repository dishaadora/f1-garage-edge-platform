-- 006: names, slugs, descriptions and tags to match the images added in 005
-- (names follow the image file names). Slugs change too, so URLs match the
-- names; safe because nothing links to the old slugs yet and contributions
-- reference artifacts by id, not slug.

UPDATE artifacts
   SET name        = 'MacBook Pro ProLED XDR',
       description = 'A laptop for building and running this project: Docker, kind clusters and data pipelines all at once.',
       updated_at  = NOW()
 WHERE slug = 'macbook-pro';

UPDATE artifacts
   SET slug        = 'mercedes-petronas-jacket',
       name        = 'Mercedes Petronas Jacket',
       description = 'A Mercedes-AMG Petronas F1 team jacket, for race weekends and garage days.',
       updated_at  = NOW()
 WHERE slug = 'williams-racing-jacket';

UPDATE artifacts
   SET slug        = 'graffiti-skateboard',
       name        = 'Graffiti Skateboard',
       description = 'A cruiser skateboard with a graffiti deck, for getting around campus.',
       tags        = ARRAY['skateboard', 'outdoors', 'street-art'],
       updated_at  = NOW()
 WHERE slug = 'winter-cool-skateboard';
