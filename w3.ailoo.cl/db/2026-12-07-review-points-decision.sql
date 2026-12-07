-- Run after 2026-12-07-review-points.sql

-- Rules of the program, written by w3.ailoo.cl when it starts so the ERP shows the same ones.
CREATE TABLE IF NOT EXISTS `reviewpointsprogram` (
  `DomainId` int NOT NULL,
  `StartDate` datetime NOT NULL,
  `CommentPoints` int NOT NULL,
  `PhotoPoints` int NOT NULL,
  `MinCommentLength` int NOT NULL,
  PRIMARY KEY (`DomainId`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

-- The moderator's decision in the ERP. Without a row here, a review is never paid.
CREATE TABLE IF NOT EXISTS `reviewpointsdecision` (
  `ReviewId` int NOT NULL,
  `Decision` varchar(10) NOT NULL COMMENT 'FULL (comment, and photo if any), COMMENT (photo does not count), NONE',
  `Username` varchar(255) NOT NULL,
  `Date` datetime NOT NULL,
  PRIMARY KEY (`ReviewId`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;
