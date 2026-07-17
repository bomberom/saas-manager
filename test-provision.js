async function run() {
  let cookie = '';
  try {
    const loginRes = await fetch('http://localhost:9000/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password: 'owner123' })
    });
    cookie = loginRes.headers.get('set-cookie');
    console.log('Login status:', loginRes.status);
    
    const provRes = await fetch('http://localhost:9000/api/provision', {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Cookie': cookie
      },
      body: JSON.stringify({
        tenantName: 'testtenant',
        domain: 'test.local',
        adminUsername: 'admin',
        adminPassword: 'password123',
        packageLevel: 'Free'
      })
    });
    const provData = await provRes.json();
    console.log('Provision:', provData);
  } catch (err) {
    console.error('Error:', err);
  }
}
run();
