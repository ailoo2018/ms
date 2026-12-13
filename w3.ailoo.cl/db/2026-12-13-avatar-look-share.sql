-- "Mis looks": public link to share a saved look (motomundi.cl/look/<ShareToken>), created the first time
-- the customer shares it. Deleting the look ends the link.
ALTER TABLE `avatarlooksaved`
  ADD COLUMN `ShareToken` varchar(16) DEFAULT NULL COMMENT 'Code of the public link; NULL = never shared' AFTER `ImageId`,
  ADD COLUMN `SharedDate` datetime DEFAULT NULL AFTER `ShareToken`,
  ADD UNIQUE KEY `UQ_AVATARLOOKSAVED_SHARE` (`ShareToken`);
