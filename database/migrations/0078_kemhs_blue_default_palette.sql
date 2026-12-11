-- Prompt EDU ERP - Migration 0078: "KEMHS Blue" becomes the platform default look.
-- Display only. Does not touch any institution's own saved colour choice
-- (institutions.theme_palette) and no academic data. Idempotent.
update platform_settings
   set value = 'kemhs-blue', updated_at = now()
 where key = 'default_theme_palette';

insert into platform_settings (key, value)
select 'default_theme_palette', 'kemhs-blue'
 where not exists (select 1 from platform_settings where key = 'default_theme_palette');
