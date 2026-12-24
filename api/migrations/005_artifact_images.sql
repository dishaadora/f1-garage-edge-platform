-- 005: point the artifacts at the new images in web/public/artifacts/.
-- (004 is already applied, so changes go in a new migration, never an edit to 004.)

UPDATE artifacts
   SET image_path = '/artifacts/macbookpro-proled-xdr.svg',
       image_alt  = 'Open laptop',
       updated_at = NOW()
 WHERE slug = 'macbook-pro';

UPDATE artifacts
   SET image_path = '/artifacts/mercedes-petronas-jacket.svg',
       image_alt  = 'Black F1 team jacket',
       updated_at = NOW()
 WHERE slug = 'williams-racing-jacket';

UPDATE artifacts
   SET image_path = '/artifacts/graffiti-skateboard.svg',
       image_alt  = 'Skateboard with a graffiti deck',
       updated_at = NOW()
 WHERE slug = 'winter-cool-skateboard';
