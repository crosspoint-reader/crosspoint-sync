-- Removing a feed also removes its articles; without this it reads every user's articles.
CREATE INDEX idx_news_articles_feed ON news_articles(feed_id);
