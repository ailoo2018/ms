-- "Mi look": the customer's own avatar, made from a photo they upload (profile.ailoo.cl /api/avatar/personal).
-- NULL = the generic avatar of their gender. The original photo is never stored, only the generated avatar.
ALTER TABLE `avatarlook`
  ADD COLUMN `BaseImageId` varchar(45) DEFAULT NULL COMMENT 'Personal avatar on the Ailoo CDN; NULL = generic avatar' AFTER `Gender`;
