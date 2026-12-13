-- "Mi look" (motomundi.cl /account/mi-look): the avatar a customer dresses with a helmet, jacket, gloves and boots.
-- See routes/account/avatar-look/avatar-look.routes.ts. One row per customer (party).
CREATE TABLE IF NOT EXISTS `avatarlook` (
  `PartyId` int NOT NULL,
  `DomainId` int NOT NULL,
  `Gender` varchar(6) NOT NULL DEFAULT 'male' COMMENT 'male or female: which base avatar is dressed',
  `Items` text COMMENT 'JSON: {"helmet": {"source": "catalog|upload|web", "productId", "imageId", "url", "title", ...}, ...}',
  `LookHash` char(64) DEFAULT NULL COMMENT 'sha256 of gender + item images of ImageId: the same look is never generated twice',
  `ImageId` varchar(45) DEFAULT NULL COMMENT 'Generated image on the Ailoo CDN (same ids as product images)',
  `GenDate` date DEFAULT NULL COMMENT 'Day of GenCount',
  `GenCount` int NOT NULL DEFAULT '0' COMMENT 'Images generated on GenDate, capped by AVATAR_LOOK_DAILY_LIMIT (each one is a paid Gemini call)',
  `CreateDate` datetime NOT NULL,
  `UpdateDate` datetime NOT NULL,
  PRIMARY KEY (`PartyId`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Looks generated per day:
--   SELECT GenDate, SUM(GenCount) FROM avatarlook GROUP BY GenDate ORDER BY GenDate DESC;
