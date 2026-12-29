import 'dotenv/config';

const token = process.env.LINKEDIN_ACCESS_TOKEN;

if (!token) {
  console.error('Missing LINKEDIN_ACCESS_TOKEN in .env');
  process.exit(1);
}

const res = await fetch('https://api.linkedin.com/v2/userinfo', {
  headers: {
    Authorization: `Bearer ${token}`,
  },
});

if (!res.ok) {
  const err = await res.text();
  console.error(`LinkedIn API error (${res.status}):`, err);
  process.exit(1);
}

const data = await res.json();
console.log('Full userinfo response:', data);
console.log(`\nPaste this into your .env:\nLINKEDIN_PERSON_URN=urn:li:person:${data.sub}`);