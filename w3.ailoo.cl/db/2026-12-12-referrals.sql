-- "Invita a tus amigxs" referral program. See services/referralService.ts.

-- One permanent, shareable code per customer (party). The code can be shared with anyone;
-- what is limited is the reward: one per new customer, at most REFERRAL_RULES.maxPerYear per referrer.
CREATE TABLE IF NOT EXISTS `referralcode` (
  `PartyId` int NOT NULL,
  `DomainId` int NOT NULL,
  `Code` varchar(12) NOT NULL,
  `Active` tinyint NOT NULL DEFAULT '1' COMMENT '0 = blocked by staff: new orders with this code are ignored',
  `CreateDate` datetime NOT NULL,
  `LastIp` varchar(45) DEFAULT NULL COMMENT 'Last IP of the referrer on the referral page, to flag friends buying from the same network',
  `LastSeenDate` datetime DEFAULT NULL,
  PRIMARY KEY (`PartyId`),
  UNIQUE KEY `UQ_REFCODE_CODE` (`Code`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

-- One row per web order placed with a referral link. No foreign keys: the record must survive
-- deleted orders and parties so a reward can never be paid twice.
CREATE TABLE IF NOT EXISTS `referral` (
  `Id` int NOT NULL AUTO_INCREMENT,
  `DomainId` int NOT NULL,
  `Code` varchar(12) NOT NULL,
  `ReferrerPartyId` int NOT NULL,
  `RefereePartyId` int NOT NULL,
  `OrderId` int NOT NULL,
  `Status` varchar(20) NOT NULL COMMENT 'PENDING, FLAGGED (waits for ReviewDecision), AWARDED, REJECTED',
  `Reason` varchar(30) DEFAULT NULL COMMENT 'Why REJECTED (NOT_NEW_CUSTOMER, SELF_REFERRAL, ...) or REFERRER_YEAR_LIMIT on an AWARDED row',
  `FlagReasons` varchar(255) DEFAULT NULL COMMENT 'Comma separated: SAME_IP_AS_REFERRER, SHARED_IP, SHARED_ADDRESS, VELOCITY',
  `ReviewDecision` varchar(10) DEFAULT NULL COMMENT 'Set by staff on FLAGGED rows: APPROVE or REJECT. The next run applies it.',
  `ReviewedBy` varchar(45) DEFAULT NULL,
  `ReviewDate` datetime DEFAULT NULL,
  `OrderBase` int NOT NULL DEFAULT '0' COMMENT 'CLP paid for products, after discounts and coupons, without shipping or mundipesos',
  `EstimatedPoints` int NOT NULL DEFAULT '0' COMMENT 'Shown to the referrer while PENDING',
  `ReferrerPoints` int NOT NULL DEFAULT '0',
  `RefereePoints` int NOT NULL DEFAULT '0',
  `ReferrerMovementId` int DEFAULT NULL,
  `RefereeMovementId` int DEFAULT NULL,
  `Ip` varchar(45) DEFAULT NULL,
  `UserAgent` varchar(255) DEFAULT NULL,
  `CreateDate` datetime NOT NULL,
  `ProcessedDate` datetime DEFAULT NULL,
  `AwardDate` datetime DEFAULT NULL,
  PRIMARY KEY (`Id`),
  UNIQUE KEY `UQ_REFERRAL_ORDER` (`OrderId`),
  KEY `IDX_REFERRAL_REFERRER` (`ReferrerPartyId`,`Status`),
  KEY `IDX_REFERRAL_REFEREE` (`RefereePartyId`),
  KEY `IDX_REFERRAL_STATUS` (`DomainId`,`Status`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

-- Staff review of flagged referrals:
--   SELECT * FROM referral WHERE Status = 'FLAGGED';
--   UPDATE referral SET ReviewDecision = 'APPROVE', ReviewedBy = 'juan', ReviewDate = NOW() WHERE Id = ?;
-- Block a code (orders already placed keep their status):
--   UPDATE referralcode SET Active = 0 WHERE Code = ?;
