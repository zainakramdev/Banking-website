require('dotenv').config();
const express = require("express")
const mongoose = require("mongoose")
const cors = require("cors")
const app = express();

app.use(express.json())
app.use(cors())

const bcrypt = require("bcryptjs")
const jwt = require("jsonwebtoken")
const UserModel = require("./models/UserModel")

const JWT_SECRET = process.env.JWT_SECRET
if (!JWT_SECRET) {
  console.error("JWT_SECRET is missing. Add it to server/.env (see .env.example).")
  process.exit(1)
}
const SALT_ROUNDS = 10

function createToken(user) {
  return jwt.sign(
    { id: user._id.toString(), email: user.email, accountNumber: user.accountNumber },
    JWT_SECRET,
    { expiresIn: "2h" }
  )
}

function publicUser(user) {
  const { password, ...userData } = user.toObject()
  return userData
}

// Checks the "Authorization: Bearer <token>" header and loads the logged-in user.
async function requireAuth(req, res, next) {
  const header = req.headers.authorization || ""
  const token = header.startsWith("Bearer ") ? header.slice(7) : null
  if (!token) {
    return res.status(401).json({ message: "Please log in first" })
  }
  try {
    const payload = jwt.verify(token, JWT_SECRET)
    const user = await UserModel.findById(payload.id)
    if (!user) {
      return res.status(401).json({ message: "Account no longer exists" })
    }
    req.user = user
    next()
  } catch (err) {
    return res.status(401).json({ message: "Session expired, please log in again" })
  }
}

mongoose.connect(process.env.MONGODB_CONNECTION)
  .then(() => {
    console.log(`Connected to db ${process.env.MONGODB_CONNECTION}`)
  })


app.post("/register", async (req, res) => {
  const { name, email, password, phoneNumber, address, accountNumber } = req.body
  if (!password || password.length < 6) {
    return res.status(400).json({ message: "Password must be at least 6 characters" })
  }
  try {
    const hashedPassword = await bcrypt.hash(password, SALT_ROUNDS)
    const user = await UserModel.create({
      name, email, password: hashedPassword, phoneNumber, address, accountNumber,
    })
    res.json({ status: "success", token: createToken(user), user: publicUser(user) })
  } catch (err) {
    if (err.code === 11000) {
      return res.status(400).json({ message: "Email or account number is already registered" })
    }
    res.status(400).json({ message: err.message })
  }
})



app.post("/", async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ status: "error", message: "Email and password are required" });
  }
  try {
    const user = await UserModel.findOne({ email: email.toLowerCase() });
    if (!user) {
      return res.status(404).json({ status: "error", message: "User does not exist" });
    }

    let passwordOk;
    if (user.password.startsWith("$2")) {
      passwordOk = await bcrypt.compare(password, user.password);
    } else {
      // Older accounts were saved with a plain-text password.
      // Accept it once, then replace it with a hash.
      passwordOk = user.password === password;
      if (passwordOk) {
        user.password = await bcrypt.hash(password, SALT_ROUNDS);
        await user.save();
      }
    }

    if (!passwordOk) {
      return res.status(401).json({ status: "error", message: "Password is incorrect" });
    }
    res.json({ status: "success", token: createToken(user), user: publicUser(user) });
  } catch (err) {
    res.status(500).json({ status: "error", message: err.message });
  }
});


app.get("/user-info/:email", requireAuth, async (req, res) => {
  if (req.params.email.toLowerCase() !== req.user.email) {
    return res.status(403).json({ message: "You can only view your own account" });
  }
  try {
    const user = await UserModel.findOne(
      { email: req.params.email },
      { password: 0 } 
    );
    if (user) {
      res.json(user);
    } else {
      res.status(404).json({ message: "User not found" });
    }
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
});

app.post("/withdraw", requireAuth, async (req, res) => {
  const { account, amount } = req.body;
  
  try {
    if (!account || !amount || isNaN(amount) || amount <= 0) {
      return res.status(400).json({ message: 'Invalid input' });
    }

    if (account !== req.user.accountNumber) {
      return res.status(403).json({ message: 'You can only withdraw from your own account' });
    }

    const parsedAmount = parseFloat(amount);

    var targetUser = await UserModel.findOne(
      {accountNumber: account}
    )
  
    if(!targetUser) {
      return res.status(400).send("Account not found")
    }
  
    if(parsedAmount > targetUser.balance) {
      return res.status(400).send("Insufficient Balance")
    }
  
    // The balance condition makes the check and the update one step,
    // so two withdrawals at the same moment cannot overdraw the account.
    const result = await UserModel.updateOne(
      {accountNumber: account, balance: {$gte: parsedAmount}},
      {$inc: {balance: -parsedAmount}}
    )
  
    if(result.modifiedCount === 0) {
      return res.status(400).send("Error Withdrawing")
    }
  
    return res.send("Withdrawal Succesful")
  } catch (error) {
    console.error('Server error:', error); // Log the error to the console
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});


app.post("/deposit", requireAuth, async (req, res) => {
  const { account, amount } = req.body;

  try {
    if (!account || !amount || isNaN(amount) || amount <= 0) {
      return res.status(400).json({ message: 'Invalid input' });
    }

    if (account !== req.user.accountNumber) {
      return res.status(403).json({ message: 'You can only deposit into your own account' });
    }

    const parsedAmount = parseFloat(amount);

    // Update account balance
    const result = await UserModel.updateOne(
      { accountNumber: account },  // Condition to match the account
      { $inc: { balance: parsedAmount } }  // Increment balance by the amount
    );

    // If no account was updated, return an error
    if (result.modifiedCount === 0) {
      return res.status(404).json({ message: 'Account not found' });
    } else {
      res.status(200).json({ message: 'Deposit successful' });
    }

  } catch (error) {
    console.error('Server error:', error); // Log the error to the console
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

app.post("/transfer", requireAuth, async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const {senderAccountNumber, recipientAccountNumber, amount} = req.body;
    
    // Input validation
    if (!senderAccountNumber || !recipientAccountNumber || !amount) {
      throw new Error('Missing required fields');
    }

    if (senderAccountNumber !== req.user.accountNumber) {
      throw new Error('You can only send money from your own account');
    }

    if (senderAccountNumber === recipientAccountNumber) {
      throw new Error('Cannot transfer to the same account');
    }
    
    const parsedAmount = parseFloat(amount);
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      throw new Error('Invalid amount');
    }

    // Check if sender and recipient exist
    const sender = await UserModel.findOne({ accountNumber: senderAccountNumber }).session(session);
    const recipient = await UserModel.findOne({ accountNumber: recipientAccountNumber }).session(session);

    if (!sender) throw new Error('Sender account not found');
    if (!recipient) throw new Error('Recipient account not found');
    if (sender.balance < parsedAmount) throw new Error('Insufficient balance');

    // Perform the transfer
    const debit = await UserModel.updateOne(
      { accountNumber: senderAccountNumber, balance: { $gte: parsedAmount } },
      { $inc: { balance: -parsedAmount } },
      { session }
    );
    if (debit.modifiedCount === 0) throw new Error('Insufficient balance');

    await UserModel.updateOne(
      { accountNumber: recipientAccountNumber },
      { $inc: { balance: parsedAmount } },
      { session }
    );

    await session.commitTransaction();
    res.json({ 
      message: 'Transfer successful',
      senderBalance: sender.balance - parsedAmount
    });

  } catch (error) {
    await session.abortTransaction();
    res.status(400).json({ message: error.message });
  } finally {
    session.endSession();
  }
});





app.listen(process.env.PORT, () => {
  console.log(`Server running on http://localhost:${process.env.PORT} 27-dec`);
});
